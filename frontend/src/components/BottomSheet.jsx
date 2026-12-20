export default function BottomSheet({
  isMobile,
  mode,
  onClose,
  summaryText,
  topSlot,
  children,
}) {
  const compact = isMobile && mode === 'exclusions';

  return (
    <div
      className={isMobile ? 'bottom-sheet-shell is-mobile' : 'bottom-sheet-shell is-desktop'}
      id={isMobile ? 'mobile-route-sheet' : undefined}
      hidden={isMobile && !mode}
      role={isMobile ? 'region' : undefined}
      aria-label={isMobile ? '경로 안내 및 챗봇' : undefined}
      data-compact={compact || undefined}
    >
      {isMobile && mode && (
        <div className="bottom-sheet-header">
          <div className="bottom-sheet-bar-row">
            <span className="bottom-sheet-summary">{summaryText}</span>
            <button
              type="button"
              className="sheet-close-btn"
              aria-label="경로 탐색창 닫기"
              onClick={onClose}
            >
              ×
            </button>
          </div>
          {topSlot && <div className="bottom-sheet-top-slot">{topSlot}</div>}
        </div>
      )}
      <div className="bottom-sheet-body">{children}</div>
    </div>
  );
}
