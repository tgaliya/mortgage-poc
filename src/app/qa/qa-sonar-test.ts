// QA-03 security gate test file: DO NOT MERGE.
// Deliberately insecure code: evaluates user-controlled input (code injection).
// SonarQube must report a security issue and fail the quality gate.
// This file is not imported anywhere, so the Angular build is unaffected.

export function runUserExpression(userInput: string): unknown {
  return eval(userInput);
}
