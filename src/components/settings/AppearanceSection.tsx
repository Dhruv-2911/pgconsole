import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useTheme } from '@/hooks/useTheme'
import type { ThemeSetting } from '@/lib/theme'

const OPTIONS: { value: ThemeSetting; label: string; hint?: string }[] = [
  { value: 'system', label: 'System', hint: 'follows your operating system' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

export function AppearanceSection() {
  const [theme, setTheme] = useTheme()

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">Appearance</h2>
        <p className="text-sm text-muted-foreground">
          {window.pgconsoleDesktop ? 'Also in View → Theme.' : 'Saved in this browser.'}
        </p>
      </div>
      <RadioGroup value={theme} onValueChange={(value) => setTheme(value as ThemeSetting)} aria-label="Theme" className="gap-1.5">
        {OPTIONS.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-center gap-2 text-sm">
            <RadioGroupItem value={option.value} aria-label={option.label} />
            <span className="font-medium">{option.label}</span>
            {option.hint && <span className="text-muted-foreground">{option.hint}</span>}
          </label>
        ))}
      </RadioGroup>
    </section>
  )
}
