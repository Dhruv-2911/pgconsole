import { useState, type ChangeEvent, type ComponentProps } from 'react'
import { Code, ConnectError } from '@connectrpc/connect'
import { CircleCheck, CircleAlert, Loader2 } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { useSaveServer, useTestServer } from '@/hooks/useSettings'
import type { Server, TestServerResponse } from '@/gen/settings_pb'

const SSL_MODES = [
  { value: 'disable', label: 'disable: never use SSL' },
  { value: 'prefer', label: 'prefer: use SSL when the server offers it' },
  { value: 'require', label: 'require: always SSL, any certificate' },
  { value: 'verify-full', label: 'verify-full: SSL with a verified certificate' },
]

// Form keys, named like the store's validation fields so a server error lands on its input.
interface FormState {
  name: string
  host: string
  port: string
  username: string
  password: string
  maintenance_database: string
  ssl_mode: string
  color: string
}

type FieldErrors = Partial<Record<keyof FormState, string>>

interface ServerDialogProps {
  server?: Server  // edit this server; add a new one when absent
  onClose: () => void
}

function initialForm(server?: Server): FormState {
  return {
    name: server?.name ?? '',
    host: server?.host ?? '',
    port: String(server?.port ?? 5432),
    username: server?.username ?? '',
    password: '',
    maintenance_database: server?.maintenanceDatabase ?? 'postgres',
    ssl_mode: server?.sslMode ?? 'prefer',
    color: server?.color ?? '',
  }
}

// A validation error for one field, or undefined when the error is something else.
function fieldError(err: unknown): { field: keyof FormState; message: string } | undefined {
  const connectErr = ConnectError.from(err)
  const field = connectErr.metadata.get('settings-field')
  if (connectErr.code !== Code.InvalidArgument || !field) return undefined
  return { field: field as keyof FormState, message: connectErr.rawMessage }
}

export function ServerDialog({ server, onClose }: ServerDialogProps) {
  const [form, setForm] = useState(() => initialForm(server))
  const [clearPassword, setClearPassword] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState('')
  const [testResult, setTestResult] = useState<TestServerResponse>()
  const testServer = useTestServer()
  const saveServer = useSaveServer()
  const busy = testServer.isPending || saveServer.isPending

  const set = (key: keyof FormState) => (e: ChangeEvent<HTMLInputElement>) => {
    setForm((f) => ({ ...f, [key]: e.target.value }))
    setErrors((errs) => ({ ...errs, [key]: undefined }))
  }

  // Absent keeps the saved password, "" clears it, anything else replaces it.
  const input = () => ({
    id: server?.id ?? '',
    name: form.name,
    host: form.host,
    port: Number(form.port),
    username: form.username,
    password: clearPassword ? '' : form.password || (server ? undefined : ''),
    maintenanceDatabase: form.maintenance_database,
    sslMode: form.ssl_mode,
    color: form.color,
  })

  const showError = (err: unknown) => {
    const invalid = fieldError(err)
    if (invalid) {
      setErrors((errs) => ({ ...errs, [invalid.field]: invalid.message }))
    } else {
      setFormError(ConnectError.from(err).rawMessage)
    }
  }

  const handleTest = async () => {
    setFormError('')
    setTestResult(undefined)
    try {
      setTestResult(await testServer.mutateAsync(input()))
    } catch (err) {
      showError(err)
    }
  }

  const handleSave = async () => {
    setFormError('')
    try {
      const { server: saved, discovery } = await saveServer.mutateAsync(input())
      if (discovery?.ok) {
        const count = discovery.databaseCount
        toastManager.add({ type: 'success', title: `Saved ${saved?.name}`, description: `${count} database${count === 1 ? '' : 's'} found` })
      } else {
        toastManager.add({ type: 'warning', title: `Saved ${saved?.name}, but couldn't list its databases`, description: discovery?.error })
      }
      onClose()
    } catch (err) {
      showError(err)
    }
  }

  const passwordPlaceholder = clearPassword
    ? 'Saved password will be cleared'
    : server?.hasPassword ? 'Unchanged' : ''

  const textField = (key: keyof FormState, label: string, props: ComponentProps<typeof Input> = {}) => (
    <div className="space-y-1.5">
      <Label htmlFor={`server-${key}`}>{label}</Label>
      <Input
        id={`server-${key}`}
        value={form[key]}
        onChange={set(key)}
        aria-invalid={errors[key] ? true : undefined}
        {...props}
      />
      {errors[key] && <p className="text-xs text-destructive">{errors[key]}</p>}
    </div>
  )

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-xl">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault()
            handleSave()
          }}
        >
          <DialogHeader>
            <DialogTitle>{server ? `Edit ${server.name}` : 'Add server'}</DialogTitle>
            <DialogDescription>
              pgconsole lists every database this login can connect to on the server.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="grid grid-cols-[1fr_7rem] gap-3">
              {textField('host', 'Host', { placeholder: '192.168.1.20 or db.example.com', autoFocus: !server })}
              {textField('port', 'Port', { type: 'number', min: 1, max: 65535 })}
            </div>
            {textField('name', 'Name', { placeholder: form.host || 'Same as host' })}
            <div className="grid grid-cols-2 gap-3">
              {textField('username', 'Username', { autoComplete: 'off' })}
              <div className="space-y-1.5">
                <Label htmlFor="server-password">Password</Label>
                <Input
                  id="server-password"
                  type="password"
                  autoComplete="new-password"
                  value={form.password}
                  placeholder={passwordPlaceholder}
                  disabled={clearPassword}
                  onChange={set('password')}
                />
                {server?.hasPassword && (
                  <button
                    type="button"
                    className="text-xs text-info-foreground hover:underline"
                    onClick={() => {
                      setClearPassword((c) => !c)
                      setForm((f) => ({ ...f, password: '' }))
                    }}
                  >
                    {clearPassword ? 'Keep saved password' : 'Clear saved password'}
                  </button>
                )}
                {server?.passwordUnreadable && !clearPassword && (
                  <p className="text-xs text-warning-foreground">The saved password can't be read on this computer. Enter it again.</p>
                )}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {textField('maintenance_database', 'Maintenance database')}
              <div className="space-y-1.5">
                <Label htmlFor="server-ssl_mode">SSL mode</Label>
                <Select value={form.ssl_mode} onValueChange={(v) => setForm((f) => ({ ...f, ssl_mode: v ?? 'prefer' }))}>
                  <SelectTrigger id="server-ssl_mode">
                    <SelectValue>{form.ssl_mode}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {SSL_MODES.map((mode) => (
                      <SelectItem key={mode.value} value={mode.value}>{mode.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {errors.ssl_mode && <p className="text-xs text-destructive">{errors.ssl_mode}</p>}
              </div>
            </div>
            <div className="grid grid-cols-[1fr_auto] items-end gap-3">
              {textField('color', 'Color (optional)', { placeholder: '#2f63f0' })}
              <span
                className="mb-1.5 size-6 rounded-full border border-border"
                style={{ backgroundColor: /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(form.color) ? form.color : 'transparent' }}
              />
            </div>

            {testResult && (
              testResult.ok ? (
                <div className="flex gap-2 rounded-lg border border-success/30 bg-success/10 p-3 text-sm text-success-foreground">
                  <CircleCheck size={16} className="mt-0.5 shrink-0" />
                  <div>
                    <div>Connected to PostgreSQL {testResult.version}</div>
                    <div className="text-xs text-success-foreground">
                      {testResult.databases.length} database{testResult.databases.length === 1 ? '' : 's'}: {testResult.databases.join(', ')}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive-foreground">
                  <CircleAlert size={16} className="mt-0.5 shrink-0" />
                  <span>{testResult.error}</span>
                </div>
              )
            )}
            {formError && <p className="text-sm text-destructive">{formError}</p>}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={handleTest} disabled={busy}>
              {testServer.isPending && <Loader2 className="animate-spin" />}
              Test
            </Button>
            <Button type="submit" disabled={busy}>
              {saveServer.isPending && <Loader2 className="animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
