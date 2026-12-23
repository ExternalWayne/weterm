import { memo, useId } from "react";

interface Props {
  isDirectory: boolean;
  expanded?: boolean;
  isLink?: boolean;
}

/** File-type colors are independent of the app's customizable accent color. */
export default memo(function FileItemIcon({ isDirectory, expanded = false, isLink = false }: Props) {
  const id = useId();
  return (
    <svg
      className={`file-item-icon ${isDirectory ? "file-item-icon-folder" : "file-item-icon-document"}`}
      width="20" height="20" viewBox="0 0 24 24" fill="none"
      aria-hidden="true" focusable="false"
    >
      <defs>
        <linearGradient id={`${id}-surface`} x1="12" y1="4" x2="12" y2="21" gradientUnits="userSpaceOnUse">
          <stop className="file-icon-top" />
          <stop className="file-icon-bottom" offset="1" />
        </linearGradient>
      </defs>
      {isDirectory ? <>
        <path className="folder-icon-back" d="M2.5 6.5a2 2 0 0 1 2-2h5l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2Z" />
        <path className="folder-icon-paper" d="M5 8h14v8H5z" />
        <path className="folder-icon-front" fill={`url(#${id}-surface)`} d={expanded
          ? "M4.7 10h16.1a1 1 0 0 1 1 1.2l-1.6 7.5a2 2 0 0 1-2 1.6H4.5a2 2 0 0 1-2-2v-6.8A1.5 1.5 0 0 1 4 10Z"
          : "M2.5 10.5A1.5 1.5 0 0 1 4 9h16a1.5 1.5 0 0 1 1.5 1.5v8a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2Z"} />
        <path className="folder-icon-highlight" d={expanded ? "M5 10.7h15.3" : "M4 9.7h16"} />
      </> : <>
        <path className="document-icon-sheet" fill={`url(#${id}-surface)`} d="M6 2.5h8l5 5v12A2 2 0 0 1 17 21.5H6a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2Z" />
        <path className="document-icon-fold" d="M14 2.5v4a1 1 0 0 0 1 1h4" />
        <path className="document-icon-lines" d="M8 11.5h7M8 14.5h7M8 17.5h4" />
      </>}
      {isLink && <>
        <rect className="file-icon-link-bg" x=".5" y="15" width="10" height="8.5" rx="2" />
        <path className="file-icon-link-arrow" d="M2.5 21v-1.3a2 2 0 0 1 2-2H8m-2-2 2 2-2 2" />
      </>}
    </svg>
  );
});
