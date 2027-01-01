import type { ReactNode } from 'react';

export type SegmentedControlOption = {
  value: string;
  label: ReactNode;
  active?: boolean;
  disabled?: boolean;
  className?: string;
};

export type SegmentedControlProps = {
  options?: readonly SegmentedControlOption[];
  label?: string;
  disabled?: boolean;
  value?: string;
  onChange?: (value: string) => void;
  children?: ReactNode;
  className?: string;
};

export function SegmentedControl({
  options,
  value,
  onChange,
  label,
  disabled,
  children,
  className,
}: SegmentedControlProps) {
  const controlClassName = ['settings-segmented-control', 'btn-group', className].filter(Boolean).join(' ');

  return (
    <fieldset className={controlClassName} aria-label={label} disabled={disabled}>
      {options
        ? options.map((option) => (
            <button
              key={option.value}
              type="button"
              className={[option.className, value === option.value || option.active ? 'active' : null]
                .filter(Boolean)
                .join(' ')}
              aria-pressed={value === option.value || !!option.active}
              disabled={option.disabled}
              onClick={() => onChange?.(option.value)}
            >
              {option.label}
            </button>
          ))
        : children}
    </fieldset>
  );
}
