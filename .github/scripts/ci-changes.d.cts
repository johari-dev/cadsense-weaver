interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
}

export function readWorkspace(): Array<WorkspacePackage>;

export function decide(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
): {
  affected: Array<string>;
  outputs: {
    build: boolean;
    robot_flow: boolean;
    test_server: boolean;
    test_web: boolean;
    test: boolean;
    test_filters: string;
    rust: boolean;
  };
};
