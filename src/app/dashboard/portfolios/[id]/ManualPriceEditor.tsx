'use client'
import { useActionState, useState } from 'react'
import { Pencil, Check } from 'lucide-react'
import { setManualPriceAction, type ActionState } from './actions'
import { Button, Input } from '@/components/ui'

// Inline "set price" control for instruments whose price source is manual.
export function ManualPriceEditor({
  portfolioId,
  instrumentId,
  currentPrice,
}: {
  portfolioId: number
  instrumentId: number
  currentPrice: string | null
}) {
  const [open, setOpen] = useState(false)
  const bound = setManualPriceAction.bind(null, portfolioId, instrumentId)
  const [state, action, pending] = useActionState<ActionState, FormData>(
    async (prev, fd) => {
      const result = await bound(prev, fd)
      if (!result?.error) setOpen(false)
      return result
    },
    undefined,
  )
  const [today, setToday] = useState('')

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => { setToday(new Date().toISOString().slice(0, 10)); setOpen(true) }}
        className="inline-flex items-center gap-1 text-xs text-(--brand) hover:underline"
      >
        <Pencil className="size-3" />
        {currentPrice ? 'Aggiorna prezzo' : 'Imposta prezzo'}
      </button>
    )
  }

  return (
    <form action={action} className="flex flex-col items-end gap-1.5 text-left">
      <Input
        name="price"
        inputMode="decimal"
        required
        autoFocus
        aria-label="Prezzo"
        placeholder="Prezzo"
        defaultValue={currentPrice ?? ''}
        className="h-7 w-28 text-right text-xs"
      />
      <Input
        name="date"
        type="date"
        required
        aria-label="Data del prezzo"
        defaultValue={today}
        max={today || undefined}
        className="h-7 w-36 text-xs"
      />
      <div className="flex gap-1">
        <Button type="submit" size="sm" loading={pending} disabled={pending}>
          <Check className="size-3.5" />
          Salva
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Annulla
        </Button>
      </div>
      {state?.error && <p className="text-xs text-(--danger)">{state.error}</p>}
    </form>
  )
}
