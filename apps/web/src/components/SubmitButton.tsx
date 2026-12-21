import { Button, type ButtonProps } from 'react-aria-components'
import { useRateLimitWait } from '../api/rateLimit'

// Tlačítko akce, které je zakázané i během čekání po odpovědi 429 (ADR-163). Jinak se chová jako Button.
export function SubmitButton(props: ButtonProps) {
  const waiting = useRateLimitWait()
  return <Button {...props} isDisabled={props.isDisabled || waiting > 0} />
}
