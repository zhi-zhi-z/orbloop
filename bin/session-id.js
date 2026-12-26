// Session ids become directory names under dataHome/sessions. Accept only the
// safe alphabet (generated ids are YYYYMMDD-HHmmss-xxxx); dots, separators,
// drive prefixes and whitespace are never valid session ids.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isValidSessionId(id) {
  return typeof id === "string" && SESSION_ID_RE.test(id);
}
