"use client";

import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";

/** A password field with a show/hide button. `className` styles the input. */
export function PasswordInput({
  value,
  onChange,
  className = "",
  wrapperClassName = "",
  placeholder,
  autoComplete,
  ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  className?: string;
  wrapperClassName?: string;
  placeholder?: string;
  autoComplete?: string;
  ariaLabel?: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className={`relative ${wrapperClassName}`}>
      <input
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        aria-label={ariaLabel}
        // Shown passwords shouldn't be spell-checked (browsers may send them out).
        spellCheck={false}
        autoCapitalize="none"
        className={`${className} pr-10`}
      />
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? "Hide password" : "Show password"}
        aria-pressed={show}
        title={show ? "Hide password" : "Show password"}
        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--muted)] hover:text-white"
      >
        {show ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}
