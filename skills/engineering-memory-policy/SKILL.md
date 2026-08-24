---
name: engineering-memory-policy
description: Controls how Pi Hermes memory and context management support engineering tasks without overriding current requirements, leaking secrets, or polluting future runs with unvalidated conclusions.
disable-model-invocation: true
---

# Engineering Memory Policy

## Authority order

Current explicit user instruction > active task contract > repository instructions and approved architecture records > validated memory > inference.

## Retrieval

Retrieve only a small, relevant set of repository-scoped memories. Label each with source, date, confidence, and stability. Treat stale tool, API, dependency, personnel, price, policy, and environment facts as untrusted until reverified.

## Writes

Write durable memory only after aggregate validation. Store stable conventions, approved decisions, recurring failure signatures, successful validation commands, and proven repository-specific patterns. Do not store chain-of-thought, secrets, credentials, raw customer data, transient task status, speculative diagnoses, or unreviewed agent claims.

## Context boundaries

Use fresh context for independent reviewers. Use forked context only for writers that need the approved task history. Before context clearing or compaction, persist the task contract, current plan state, decisions, open defects, baseline, and evidence paths. `pi-clear` is a boundary tool, not a substitute for checkpointing.
