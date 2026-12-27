import { useRef } from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from "lucide-react";
import SshTerminal from "../components/SshTerminal";
import type { SshTerminalHandle } from "../components/SshTerminal";
import type { SessionConfig } from "../types";

interface Props {
  session: SessionConfig;
  fontSize?: number;
  fontFamily?: string;
  terminalBgColor?: string;
  terminalFgColor?: string;
}

const CONTROL_KEYS: Array<{ label: string; data: string }> = [
  { label: "Esc", data: "\x1b" },
  { label: "Tab", data: "\t" },
  { label: "C-c", data: "\x03" },
  { label: "C-d", data: "\x04" },
  { label: "C-l", data: "\x0c" },
  { label: "C-z", data: "\x1a" },
];

export default function MobileTerminal({
  session, fontSize, fontFamily, terminalBgColor, terminalFgColor,
}: Props) {
  const termRef = useRef<SshTerminalHandle>(null);
  const send = (data: string) => termRef.current?.sendData(data);

  return (
    <div className="m-terminal">
      <div className="m-terminal-host">
        <SshTerminal
          ref={termRef}
          session={session}
          fontSize={fontSize}
          fontFamily={fontFamily}
          terminalBgColor={terminalBgColor}
          terminalFgColor={terminalFgColor}
        />
      </div>
      <div className="m-keybar" role="toolbar" aria-label="Terminal keys">
        <div className="m-keybar-scroll">
          {CONTROL_KEYS.map(key => (
            <button
              key={key.label}
              type="button"
              className="m-key"
              onMouseDown={e => e.preventDefault()}
              onClick={() => send(key.data)}
            >
              {key.label}
            </button>
          ))}
        </div>
        <div className="m-keybar-arrows">
          <button
            type="button"
            className="m-key"
            aria-label="Left arrow"
            onMouseDown={e => e.preventDefault()}
            onClick={() => send("\x1b[D")}
          >
            <ArrowLeft size={16} />
          </button>
          <button
            type="button"
            className="m-key"
            aria-label="Up arrow"
            onMouseDown={e => e.preventDefault()}
            onClick={() => send("\x1b[A")}
          >
            <ArrowUp size={16} />
          </button>
          <button
            type="button"
            className="m-key"
            aria-label="Down arrow"
            onMouseDown={e => e.preventDefault()}
            onClick={() => send("\x1b[B")}
          >
            <ArrowDown size={16} />
          </button>
          <button
            type="button"
            className="m-key"
            aria-label="Right arrow"
            onMouseDown={e => e.preventDefault()}
            onClick={() => send("\x1b[C")}
          >
            <ArrowRight size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
