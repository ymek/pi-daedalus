import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  QUEUE_MODE_LABELS,
  completePromotedTaskItems,
  dispatchTaskItem,
  enqueueTaskItem,
  promoteTaskItemsToGoal,
  readTaskLedger,
  readyTaskItems,
  reconcileTaskItem,
  recoverTaskLedger,
  taskLedgerPath,
  validateTaskGraph,
} from "../extensions/shared/task-manager.ts";

const SESSION = "/tmp/pi-task-manager-session.jsonl";

async function workspace(run: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-task-manager-"));
  try {
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("six queue modes persist stable IDs, friendly labels, and idempotent requests", async () => {
  await workspace(async (cwd) => {
    assert.deepEqual(Object.keys(QUEUE_MODE_LABELS), [
      "prompt",
      "steer",
      "follow-up",
      "task",
      "idea",
      "control",
    ]);
    assert.equal(QUEUE_MODE_LABELS["follow-up"], "After current work");

    const modes = Object.keys(QUEUE_MODE_LABELS) as Array<keyof typeof QUEUE_MODE_LABELS>;
    for (const [index, mode] of modes.entries()) {
      const item = await enqueueTaskItem(cwd, SESSION, {
        requestId: `request-${index}`,
        mode,
        payload: {
          summary: `Queue ${mode}`,
          ...(mode === "control"
            ? {
                target: "goal:current",
                confirmed: true,
                provenance: "ui-confirmation:test",
              }
            : {}),
          ignoredSecret: "sk-secret-must-not-persist",
        },
      });
      assert.equal(item.mode, mode);
      assert.equal(item.status, "queued");
      assert.equal("ignoredSecret" in item.payload, false);
    }

    const first = await enqueueTaskItem(cwd, SESSION, {
      requestId: "request-idempotent",
      mode: "task",
      payload: { summary: "Implement auth", allowedPaths: ["src/auth.ts"] },
    });
    const repeated = await enqueueTaskItem(cwd, SESSION, {
      requestId: "request-idempotent",
      mode: "task",
      payload: { summary: "Implement auth", allowedPaths: ["src/auth.ts"] },
    });
    assert.equal(repeated.id, first.id);
    await assert.rejects(
      enqueueTaskItem(cwd, SESSION, {
        requestId: "request-idempotent",
        mode: "idea",
        payload: { summary: "Different intent" },
      }),
      /requestId.*different|conflict/i,
    );
    await assert.rejects(
      enqueueTaskItem(cwd, SESSION, {
        requestId: "control-unconfirmed",
        mode: "control",
        payload: { summary: "Stop", target: "goal:current" },
      }),
      /confirmation/i,
    );

    const ledger = await readTaskLedger(cwd, SESSION);
    assert.equal(ledger.schemaVersion, 1);
    assert.equal(ledger.items.length, 7);
    const path = taskLedgerPath(cwd, SESSION);
    const forwardCompatible = JSON.parse(await readFile(path, "utf8"));
    forwardCompatible.items[0].mode = "future-mode";
    await writeFile(path, `${JSON.stringify(forwardCompatible)}\n`, "utf8");
    const future = (await readTaskLedger(cwd, SESSION)).items[0]!;
    assert.equal(future.mode, "future-mode");
    await assert.rejects(
      reconcileTaskItem(
        cwd,
        SESSION,
        future.id,
        "cancelled",
        "unknown modes stay read-only",
      ),
      /read-only/i,
    );
  });
});

test("ready tracked tasks promote atomically into one goal and complete by exact digest", async () => {
  await workspace(async (cwd) => {
    const first = await enqueueTaskItem(cwd, SESSION, {
      requestId: "queued-first",
      mode: "task",
      payload: { summary: "First queued task" },
    });
    const second = await enqueueTaskItem(cwd, SESSION, {
      requestId: "queued-second",
      mode: "task",
      payload: { summary: "Second queued task" },
    });
    await assert.rejects(
      promoteTaskItemsToGoal(
        cwd,
        SESSION,
        [first.id, "missing"],
        "promoted to goal deadbeef",
      ),
      /Unknown task-manager item/,
    );
    assert.ok(
      (await readTaskLedger(cwd, SESSION)).items.every(
        (item) => item.status === "queued",
      ),
    );
    await promoteTaskItemsToGoal(
      cwd,
      SESSION,
      [first.id, second.id],
      "promoted to goal deadbeef",
    );
    assert.deepEqual(
      (await readTaskLedger(cwd, SESSION)).items.map((item) => item.status),
      ["promoted", "promoted"],
    );
    assert.deepEqual(readyTaskItems(await readTaskLedger(cwd, SESSION)), []);
    await completePromotedTaskItems(
      cwd,
      SESSION,
      "wrong",
      new Set([first.id, second.id]),
    );
    assert.ok(
      (await readTaskLedger(cwd, SESSION)).items.every(
        (item) => item.status === "promoted",
      ),
    );
    await completePromotedTaskItems(
      cwd,
      SESSION,
      "deadbeef",
      new Set([first.id, second.id]),
    );
    assert.ok(
      (await readTaskLedger(cwd, SESSION)).items.every(
        (item) => item.status === "handled",
      ),
    );
  });
});

test("dependency graph rejects invalid edges and computes ready intent without launching", async () => {
  await workspace(async (cwd) => {
    const root = await enqueueTaskItem(cwd, SESSION, {
      requestId: "task-root",
      mode: "task",
      payload: { summary: "Root task" },
    });
    const child = await enqueueTaskItem(cwd, SESSION, {
      requestId: "task-child",
      mode: "task",
      payload: { summary: "Child task" },
      dependsOn: [root.id],
    });
    assert.deepEqual(readyTaskItems(await readTaskLedger(cwd, SESSION)).map((item) => item.id), [root.id]);
    await assert.rejects(
      dispatchTaskItem(cwd, SESSION, child.id, async () => {}),
      /dependenc|not ready/i,
    );

    await reconcileTaskItem(cwd, SESSION, root.id, "handled", "accepted proof");
    assert.deepEqual(readyTaskItems(await readTaskLedger(cwd, SESSION)).map((item) => item.id), [child.id]);

    await assert.rejects(
      enqueueTaskItem(cwd, SESSION, {
        requestId: "missing-dependency",
        mode: "task",
        payload: { summary: "Missing dependency" },
        dependsOn: ["not-present"],
      }),
      /unknown dependency/i,
    );
    await assert.rejects(
      enqueueTaskItem(cwd, SESSION, {
        requestId: "duplicate-dependency",
        mode: "task",
        payload: { summary: "Duplicate dependency" },
        dependsOn: [root.id, root.id],
      }),
      /duplicate dependency/i,
    );
    await assert.rejects(
      enqueueTaskItem(cwd, SESSION, {
        requestId: "self-dependency",
        mode: "task",
        payload: { summary: "Self dependency" },
        dependsOn: ["self-dependency"],
      }),
      /self|cycle/i,
    );

    const a = await enqueueTaskItem(cwd, SESSION, {
      requestId: "cycle-a",
      mode: "task",
      payload: { summary: "Cycle A" },
    });
    const b = await enqueueTaskItem(cwd, SESSION, {
      requestId: "cycle-b",
      mode: "task",
      payload: { summary: "Cycle B" },
      dependsOn: [a.id],
    });
    assert.throws(
      () =>
        validateTaskGraph([
          { ...a, dependsOn: [b.id] },
          { ...b, dependsOn: [a.id] },
        ]),
      /cycle/i,
    );
  });
});

test("dispatch crash boundaries recover conservatively without claiming delivery", async () => {
  await workspace(async (cwd) => {
    const uncertain = await enqueueTaskItem(cwd, SESSION, {
      requestId: "dispatch-uncertain",
      mode: "follow-up",
      payload: { summary: "Send after current work" },
    });
    let calls = 0;
    await assert.rejects(
      dispatchTaskItem(
        cwd,
        SESSION,
        uncertain.id,
        async () => {
          calls += 1;
        },
        {
          fault(stage) {
            if (stage === "after-dispatch") throw new Error("simulated crash");
          },
        },
      ),
      /simulated crash/,
    );
    assert.equal(calls, 1);
    assert.equal((await readTaskLedger(cwd, SESSION)).items.find((item) => item.id === uncertain.id)?.status, "dispatching");

    const recovered = await recoverTaskLedger(cwd, SESSION);
    const recoveredItem = recovered.items.find((item) => item.id === uncertain.id)!;
    assert.equal(recoveredItem.status, "delivery-uncertain");
    assert.match(recoveredItem.lastReason ?? "", /may have happened|duplicate/i);

    await assert.rejects(
      reconcileTaskItem(
        cwd,
        SESSION,
        uncertain.id,
        "retry",
        "operator forgot confirmation",
      ),
      /confirmation|duplicate/i,
    );
    await reconcileTaskItem(
      cwd,
      SESSION,
      uncertain.id,
      "retry",
      "operator accepts duplicate risk",
      { confirmed: true },
    );
    const attempted = await dispatchTaskItem(cwd, SESSION, uncertain.id, async () => {});
    assert.equal(attempted.status, "attempted");
    assert.equal("deliveredAt" in attempted, false);

    const receiptCrash = await enqueueTaskItem(cwd, SESSION, {
      requestId: "receipt-crash",
      mode: "steer",
      payload: { summary: "Guide current turn" },
    });
    await assert.rejects(
      dispatchTaskItem(cwd, SESSION, receiptCrash.id, async () => {}, {
        fault(stage) {
          if (stage === "after-receipt") throw new Error("after receipt crash");
        },
      }),
      /after receipt crash/,
    );
    assert.equal((await readTaskLedger(cwd, SESSION)).items.find((item) => item.id === receiptCrash.id)?.status, "attempted");
  });
});

test("a retirement discovered after dispatch intent safely restores only that queued item", async () => {
  await workspace(async (cwd) => {
    const queued = await enqueueTaskItem(cwd, SESSION, {
      requestId: "retired-before-send",
      mode: "follow-up",
      payload: { summary: "Do not send after retirement" },
    });
    let live = true;
    let sends = 0;
    const result = await dispatchTaskItem(
      cwd,
      SESSION,
      queued.id,
      async () => {
        live = false;
        if (!live) return "deferred";
        sends += 1;
      },
      { mutationAllowed: () => live },
    );
    assert.equal(sends, 0);
    assert.equal(result.status, "queued");
    assert.equal(result.attempts, 0);
    assert.equal(result.lastAttemptAt, undefined);
    assert.doesNotMatch(result.lastReason ?? "", /uncertain/i);
  });
});

test("retired ledger publication removes its staged temporary file", async () => {
  await workspace(async (cwd) => {
    let checks = 0;
    await assert.rejects(
      enqueueTaskItem(
        cwd,
        SESSION,
        {
          requestId: "retired-ledger-stage",
          mode: "task",
          payload: { summary: "Do not publish staged ledger" },
        },
        { mutationAllowed: () => ++checks < 3 },
      ),
      /fenced by a retired live session/,
    );
    const directory = dirname(taskLedgerPath(cwd, SESSION));
    assert.ok(
      (await readdir(directory)).every((entry) => !entry.endsWith(".tmp")),
      "a failed ledger publication must not strand a staged temp file",
    );
  });
});

test("a concurrent reconciliation cannot be overwritten by a late dispatch receipt", async () => {
  await workspace(async (cwd) => {
    const queued = await enqueueTaskItem(cwd, SESSION, {
      requestId: "reconcile-during-dispatch",
      mode: "prompt",
      payload: { summary: "Preserve reconciled state" },
    });
    await assert.rejects(
      dispatchTaskItem(cwd, SESSION, queued.id, async () => {
        await reconcileTaskItem(
          cwd,
          SESSION,
          queued.id,
          "handled",
          "Operator resolved the item while dispatch was pending",
        );
      }),
      /intent changed/i,
    );
    const current = (await readTaskLedger(cwd, SESSION)).items.find(
      (item) => item.id === queued.id,
    );
    assert.equal(current?.status, "handled");
    assert.doesNotMatch(current?.lastReason ?? "", /delivery-uncertain/i);
  });
});

test("payloads are bounded and corrupt ledgers remain preserved and blocked", async () => {
  await workspace(async (cwd) => {
    const awsSecretName = ["AWS", "SECRET", "ACCESS", "KEY"].join("_");
    const awsSessionName = ["AWS", "SESSION", "TOKEN"].join("_");
    const awsSecret = ["abcdEFGH1234567890", "abcdEFGH1234567890abcd"].join("");
    const awsSession = ["sessiontoken123456", "7890abcdef"].join("");
    const item = await enqueueTaskItem(cwd, SESSION, {
      requestId: "redaction",
      mode: "task",
      payload: {
        summary: `Use Bearer abcdef123456, Authorization: Basic dXNlcjpzZWNyZXQ=, ghp_1234567890abcdef, AKIA1234567890ABCDEF, ${awsSecretName}="${awsSecret}", ${awsSessionName}='${awsSession}', eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123, and sk-live-secret ${"x".repeat(800)}`,
        target: "worker:1",
        allowedPaths: Array.from({ length: 30 }, (_, index) => `src/path-${index}.ts`),
        fullHistory: "must not persist",
        providerErrorBody: "must not persist",
      },
    });
    assert.ok(item.payload.summary.length <= 512);
    assert.doesNotMatch(
      item.payload.summary,
      /abcdef123456|dXNlcjpzZWNyZXQ|ghp_1234567890abcdef|AKIA1234567890ABCDEF|abcdEFGH1234567890|sessiontoken1234567890|eyJhbGciOiJIUzI1NiJ9|sk-live-secret/,
    );
    assert.equal(item.payload.allowedPaths?.length, 20);
    assert.equal("fullHistory" in item.payload, false);
    assert.equal("providerErrorBody" in item.payload, false);
    assert.equal(item.payload.redacted, true);
    await reconcileTaskItem(
      cwd,
      SESSION,
      item.id,
      "blocked",
      "Authorization: Basic dXNlcjpzZWNyZXQ= ghp_1234567890abcdef",
    );
    const reconciled = (await readTaskLedger(cwd, SESSION)).items.find(
      (candidate) => candidate.id === item.id,
    );
    assert.doesNotMatch(
      reconciled?.lastReason ?? "",
      /dXNlcjpzZWNyZXQ|ghp_1234567890abcdef/,
    );

    const corruptCwd = await mkdtemp(join(tmpdir(), "pi-task-manager-corrupt-"));
    try {
      const path = taskLedgerPath(corruptCwd, SESSION);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "{ definitely not json", "utf8");
      const blocked = await readTaskLedger(corruptCwd, SESSION);
      assert.equal(blocked.blocked?.reason, "corrupt-ledger");
      assert.equal(await readFile(path, "utf8"), "{ definitely not json");
      await assert.rejects(
        enqueueTaskItem(corruptCwd, SESSION, {
          requestId: "must-not-reset",
          mode: "task",
          payload: { summary: "Do not overwrite corruption" },
        }),
        /corrupt|blocked/i,
      );
      assert.equal(await readFile(path, "utf8"), "{ definitely not json");

      await writeFile(
        path,
        `${JSON.stringify({
          schemaVersion: 1,
          revision: 1,
          sessionKey: "session",
          items: [
            {
              ...item,
              id: "corrupt-dag",
              requestId: "corrupt-dag",
              dependsOn: ["missing"],
            },
          ],
        })}\n`,
        "utf8",
      );
      const semantic = await readTaskLedger(corruptCwd, SESSION);
      assert.equal(semantic.blocked?.reason, "corrupt-ledger");

      await writeFile(
        path,
        `${JSON.stringify({
          schemaVersion: 1,
          revision: 1,
          sessionKey: "session",
          items: [
            {
              ...item,
              id: "malformed-payload",
              requestId: "malformed-payload",
              payload: {
                schemaVersion: 1,
                summary: "AKIA1234567890ABCDEF",
                unexpected: "must be default-denied",
              },
            },
          ],
        })}\n`,
        "utf8",
      );
      const malformed = await readTaskLedger(corruptCwd, SESSION);
      assert.equal(malformed.blocked?.reason, "corrupt-ledger");
      await assert.rejects(
        dispatchTaskItem(
          corruptCwd,
          SESSION,
          "malformed-payload",
          async () => assert.fail("corrupt payload must not dispatch"),
        ),
        /corrupt|invalid item/i,
      );
    } finally {
      await rm(corruptCwd, { recursive: true, force: true });
    }
  });
});
