import { useId, useState } from 'react'
import { FieldError, Label, TextArea, TextField } from 'react-aria-components'

// Pole editoru šablon. Textové pole se zápisem drží text, který uživatel píše, a do modelu posílá převedené uzly, aby se
// rozepsaný zápis (například **tuč) pod kurzorem nepřepisoval.
export function MarkupField<T>(props: { label: string; initial: string; parse(text: string): T; onChange(value: T): void; description?: string; errors?: string[]; rows?: number; isReadOnly?: boolean }) {
  const [text, setText] = useState(props.initial)
  return (
    <TextField
      className="field wide"
      validationBehavior="aria"
      value={text}
      isReadOnly={props.isReadOnly ?? false}
      isInvalid={!!props.errors?.length}
      onChange={(v) => {
        setText(v)
        props.onChange(props.parse(v))
      }}
    >
      <Label>{props.label}</Label>
      <TextArea rows={props.rows ?? 5} spellCheck />
      {props.description ? <p className="hint">{props.description}</p> : null}
      <FieldError>{props.errors?.join(' ')}</FieldError>
    </TextField>
  )
}

export function SelectField<V extends string | number>(props: { label: string; value: V; options: { value: V; label: string }[]; onChange(value: V): void; isDisabled?: boolean; description?: string }) {
  const id = useId()
  return (
    <div className="field">
      <label htmlFor={id}>{props.label}</label>
      <select
        id={id}
        value={String(props.value)}
        disabled={props.isDisabled ?? false}
        onChange={(e) => {
          const o = props.options.find((x) => String(x.value) === e.target.value)
          if (o) props.onChange(o.value)
        }}
        {...(props.description ? { 'aria-describedby': `${id}-hint` } : {})}
      >
        {props.options.map((o) => (
          <option key={String(o.value)} value={String(o.value)}>
            {o.label}
          </option>
        ))}
      </select>
      {props.description ? (
        <p className="hint" id={`${id}-hint`}>
          {props.description}
        </p>
      ) : null}
    </div>
  )
}
