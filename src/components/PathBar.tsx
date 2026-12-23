import { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import SFSymbol from "./SFSymbol";

interface Props {
  type: "remote" | "local";
  currentPath: string;
  onNavigate: (path: string) => void;
}

/**
 * Editable folder path field. Rendered inside the server header cell, directly
 * below the connection name, so both share one compact header block.
 */
export default function PathBar({ type, currentPath, onNavigate }: Props) {
  const [location, setLocation] = useState(currentPath);
  useEffect(() => { setLocation(currentPath); }, [currentPath]);

  return (
    <div className="path-bar">
      <SFSymbol name="folder" size={11} fallback={<FolderOpen size={11} />} />
      <input
        className="path-bar-input"
        aria-label={type === "remote" ? "Remote folder path" : "Local folder path"}
        title="Enter a folder path and press Return to jump there"
        placeholder={type === "remote" ? "Remote path…" : "Local path…"}
        value={location}
        onChange={e => setLocation(e.target.value)}
        onFocus={e => e.currentTarget.select()}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            const next = location.trim();
            if (next) onNavigate(next);
            else setLocation(currentPath);
          } else if (e.key === "Escape") {
            setLocation(currentPath);
            e.currentTarget.blur();
          }
        }}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
      />
    </div>
  );
}
