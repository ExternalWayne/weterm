import { useId } from "react";
import { linkModes, modeNames, type LinkMode } from "../linkMode";

interface Props {
  value: LinkMode;
  onChange: (mode: LinkMode) => void;
  disabled: boolean;
  allowed?: readonly LinkMode[];
}

export default function LinkModePicker({ value, onChange, disabled, allowed = linkModes }: Props) {
  const name = useId();
  return (
    <div className="link-mode-picker" role="radiogroup" aria-label="连接模式">
      {allowed.map(mode => (
        <label key={mode} data-selected={value === mode}>
          <input type="radio" name={name} checked={value === mode} disabled={disabled}
            onChange={() => onChange(mode)} value={mode} />
          <span>{modeNames[mode]}</span>
        </label>
      ))}
    </div>
  );
}
