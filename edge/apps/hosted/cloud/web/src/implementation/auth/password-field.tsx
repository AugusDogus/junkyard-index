import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";

export function PasswordField({
  id,
  label,
  placeholder,
  current = false,
  forgot,
}: {
  readonly id: string;
  readonly label: string;
  readonly placeholder: string;
  readonly current?: boolean;
  readonly forgot?: string | undefined;
}) {
  const [visible, setVisible] = useState(false);

  const Icon = visible ? EyeOff : Eye;

  return (
    <div>
      <div className="flex items-center justify-between">
        <label htmlFor={id}>{label}</label>
        {forgot && <a href={forgot}>Forgot password?</a>}
      </div>
      <div className="relative">
        <input
          name={id}
          id={id}
          type={visible ? "text" : "password"}
          autoComplete={current ? "current-password" : "new-password"}
          required
          placeholder={placeholder}
          className="pr-14"
        />
        <button
          className="auth-password-toggle"
          type="button"
          aria-label={(visible ? "Hide " : "Show ") + label.toLowerCase()}
          aria-pressed={visible}
          onClick={() => setVisible(!visible)}
        >
          <Icon className="mx-auto size-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
