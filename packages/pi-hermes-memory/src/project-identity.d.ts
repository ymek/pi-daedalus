export declare const PROJECT_ROOT_MARKER: string;

export declare function scopedProjectName(
  readableName: string,
  identityRoot: string,
): string;

export declare function prepareScopedProjectStore(
  projectsRoot: string,
  legacyNames: readonly string[],
  scopedName: string,
  identityRoot: string,
): void;
