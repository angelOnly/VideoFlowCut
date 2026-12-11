export function validationRoot(repoRoot?: string): string;
export function createValidationRun(name: string, repoRoot?: string): Promise<string>;
export function resolveValidationRun(path: string, repoRoot?: string): Promise<string>;
