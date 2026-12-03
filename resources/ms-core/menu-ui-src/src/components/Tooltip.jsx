// Support text of an action button (handoff 5.4). It is the `aria-describedby` target, shown on hover and keyboard
// focus of the parent, which must carry the `group` class and `relative`. Only `opacity` changes (150 ms).
export function Tooltip({ id, children }) {
  return (
    <span
      id={id}
      role="tooltip"
      className={
        "pointer-events-none absolute right-0 bottom-[calc(100%+0.6rem)] w-60 rounded-engraved border border-brass " +
        "bg-night px-3 py-2 text-left font-serif text-sm font-normal leading-[1.35] tracking-normal text-parchment " +
        "normal-case whitespace-normal opacity-0 transition-opacity duration-150 ease-(--ease-standard) " +
        "group-hover:opacity-100 group-focus-visible:opacity-100"
      }
    >
      {children}
    </span>
  );
}

export default Tooltip;
