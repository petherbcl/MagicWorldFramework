// Header: corner ornament, the title (initial focus target, handoff 2) and the close (X) button.
export default function MenuHeader({ titleRef, onClose }) {
  return (
    <header className="menu-header">
      <span className="menu-header__corner" aria-hidden="true" />
      <h1 className="menu-title" id="menu-title" tabIndex={-1} ref={titleRef}>Menu</h1>
      <button type="button" className="menu-close" aria-label="Fechar menu" onClick={onClose}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </header>
  );
}
