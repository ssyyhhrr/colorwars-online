/**
 * Copy text, reporting whether it actually landed on the clipboard.
 *
 * The async clipboard API only exists in a secure context, so a room served
 * over plain HTTP has no `navigator.clipboard` at all and reaching for it
 * throws. The older selection-based command has no such requirement and is the
 * only thing that works there, so it stands in whenever the modern path is
 * missing or refused.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (window.isSecureContext && "clipboard" in navigator) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Blocked or refused rather than absent — fall through and try the other
    // way before giving up on it.
  }
  return selectionCopy(text);
}

function selectionCopy(text: string): boolean {
  const previous = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = text;
  // Readonly keeps the on-screen keyboard down on phones.
  field.setAttribute("readonly", "");
  // Inside the viewport but invisible: a field that is off-screen or hidden
  // cannot be selected on some mobile browsers, and it is the selection that
  // gets copied.
  field.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;";
  document.body.appendChild(field);

  let copied: boolean;
  try {
    field.focus();
    field.select();
    // iOS ignores select() on a readonly field; a range over its contents is
    // the form it honours.
    const range = document.createRange();
    range.selectNodeContents(field);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    field.setSelectionRange(0, text.length);
    // Deprecated, and still the only way to copy over plain HTTP; see above.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }

  document.body.removeChild(field);
  window.getSelection()?.removeAllRanges();
  previous?.focus();
  return copied;
}
