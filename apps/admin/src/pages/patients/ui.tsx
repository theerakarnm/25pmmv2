import { initialsOf } from "../../session.ts";

export function Avatar({ name, size }: { readonly name: string; readonly size: "small" | "large" }) {
  return (
    <span className={`avatar pt-avatar pt-avatar-${size}`} aria-hidden="true">
      {initialsOf(name)}
    </span>
  );
}

type Option<Value extends string> = { readonly value: Value; readonly label: string; readonly count?: number };

type SegmentedProps<Value extends string> = {
  readonly label: string;
  readonly options: readonly Option<Value>[];
  readonly value: Value;
  readonly onChange: (value: Value) => void;
};

export function Segmented<Value extends string>({ label, options, value, onChange }: SegmentedProps<Value>) {
  return (
    <div role="group" aria-label={label} className="pt-seg">
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
          {option.count === undefined ? null : <span className="pt-num">{option.count}</span>}
        </button>
      ))}
    </div>
  );
}
