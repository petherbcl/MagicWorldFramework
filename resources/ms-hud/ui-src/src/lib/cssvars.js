// The ONLY place in the page that writes a dynamic style value (CSSOM, never a `style=` attribute or an injected
// <style>). If TASK-01 finds that `style.setProperty` is blocked under the CEF CSP (plan R1), this single file is
// replaced by the alternative and nothing else changes.
export function setVar(element, name, value) {
  element.style.setProperty(name, String(value));
}
