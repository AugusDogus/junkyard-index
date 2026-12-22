import { useState, type InputHTMLAttributes } from "react";

const label = "flex items-center gap-2 text-sm leading-none font-medium select-none";

const control =
  "placeholder:text-muted-foreground border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 dark:bg-input/30 w-full min-w-0 rounded-lg border px-3 text-base transition-colors outline-none focus-visible:ring-3 pointer-fine:md:text-sm disabled:pointer-events-none disabled:opacity-50";

function InputField({
  id,
  title,
  hint,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { id: string; title: string; hint?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className={label}>
        {title}
      </label>
      <input
        {...props}
        id={id}
        name={id}
        aria-describedby={hint ? id + "-hint" : undefined}
        className={control + " h-9 py-1"}
      />
      {hint && (
        <p id={id + "-hint"} className="text-muted-foreground text-xs">
          {hint}
        </p>
      )}
    </div>
  );
}

export function ContactFields({ email, edit }: { email: string; edit: (value: string) => void }) {
  const [length, setLength] = useState(0);

  return (
    <>
      <InputField
        id="name"
        title="Name"
        type="text"
        placeholder="Your name"
        required
        maxLength={100}
      />
      <InputField
        id="email"
        title="Email"
        type="email"
        placeholder="you@example.com"
        required
        value={email}
        onChange={(event) => edit(event.target.value)}
      />
      <div className="flex flex-col gap-1.5">
        <label htmlFor="message" className={label}>
          Message
        </label>
        <textarea
          id="message"
          name="message"
          placeholder="How can we help you?"
          required
          minLength={10}
          maxLength={5000}
          rows={6}
          aria-describedby="message-count"
          onChange={(event) => setLength(event.target.value.length)}
          className={control + " min-h-[120px] py-2"}
        />
        <p id="message-count" className="text-muted-foreground text-xs tabular-nums">
          {length}/5000 characters
        </p>
      </div>
    </>
  );
}

export function YardFields({ email, edit }: { email: string; edit: (value: string) => void }) {
  return (
    <>
      <InputField
        id="yardName"
        title="Yard name"
        type="text"
        placeholder="e.g. Ace Auto Salvage"
        required
        minLength={2}
        maxLength={200}
      />
      <InputField
        id="website"
        title="Website"
        type="text"
        placeholder="https://... (if they have one)"
        maxLength={500}
        hint="Optional."
      />
      <InputField
        id="email"
        title="Your email"
        type="email"
        placeholder="you@example.com"
        value={email}
        onChange={(event) => edit(event.target.value)}
        hint="Optional. Only if you'd like us to follow up."
      />
    </>
  );
}
