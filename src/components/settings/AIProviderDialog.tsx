import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { Code, ConnectError } from '@connectrpc/connect'
import { CircleCheck, CircleAlert, Loader2, RefreshCw } from 'lucide-react'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import {
  Autocomplete,
  AutocompleteInput,
  AutocompletePopup,
  AutocompleteList,
  AutocompleteItem,
  AutocompleteEmpty,
} from '@/components/ui/autocomplete'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { useListAIModels, useSaveAIProvider, useTestAIProvider } from '@/hooks/useSettings'
import type { AIModel, AIProvider, TestAIProviderResponse } from '@/gen/settings_pb'
import { AI_VENDOR_LABELS } from './ai-vendors'

// Form keys, named like the store's validation fields so a server error lands on its input.
interface FormState {
  vendor: string
  base_url: string
  api_key: string
  model: string
  name: string
}

type FieldErrors = Partial<Record<keyof FormState, string>>

type ModelsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'loaded'; models: AIModel[] }
  | { status: 'no_list' }
  | { status: 'error'; error: string }

interface AIProviderDialogProps {
  provider?: AIProvider // edit this provider; add a new one when absent
  vendors: string[] // vendors offered when adding
  onClose: () => void
}

const NO_LIST_NOTE = 'This endpoint has no model list. Type the model name.'

// A validation error for one field, or undefined when the error is something else.
function fieldError(err: unknown): { field: keyof FormState; message: string } | undefined {
  const connectErr = ConnectError.from(err)
  const field = connectErr.metadata.get('settings-field')
  if (connectErr.code !== Code.InvalidArgument || !field) return undefined
  return { field: field as keyof FormState, message: connectErr.rawMessage }
}

function endpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return ''
  }
}

export function AIProviderDialog({ provider, vendors, onClose }: AIProviderDialogProps) {
  const [form, setForm] = useState<FormState>(() => ({
    vendor: provider?.vendor ?? vendors[0] ?? '',
    base_url: provider?.baseUrl ?? '',
    api_key: '',
    model: provider?.model ?? '',
    name: provider?.name ?? '',
  }))
  const [clearKey, setClearKey] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState('')
  const [testResult, setTestResult] = useState<TestAIProviderResponse>()
  const [models, setModels] = useState<ModelsState>({ status: 'idle' })
  const listModels = useListAIModels()
  const testProvider = useTestAIProvider()
  const saveProvider = useSaveAIProvider()
  const busy = testProvider.isPending || saveProvider.isPending
  // The fields the shown list was loaded with, and a counter so a slow answer can't
  // replace a newer one.
  const loadedFor = useRef('')
  const loadSeq = useRef(0)

  const compatible = form.vendor === 'openai-compatible'
  const hasSavedKey = !!provider?.hasApiKey && !clearKey

  // Absent keeps the saved key, "" clears it, anything else replaces it.
  const apiKey = () => (clearKey ? '' : form.api_key || (provider ? undefined : ''))

  const input = () => ({
    id: provider?.id ?? '',
    vendor: form.vendor,
    name: form.name,
    model: form.model,
    baseUrl: compatible ? form.base_url : '',
    apiKey: apiKey(),
  })

  // The list needs an endpoint (OpenAI-compatible) or a key (other vendors).
  const canLoadModels = compatible ? form.base_url.trim() !== '' : form.api_key !== '' || hasSavedKey

  const loadModels = async (force = false) => {
    if (!canLoadModels) return
    const request = input()
    const signature = JSON.stringify([request.vendor, request.baseUrl, request.apiKey])
    if (!force && signature === loadedFor.current) return
    loadedFor.current = signature
    const seq = ++loadSeq.current
    setModels({ status: 'loading' })
    try {
      const res = await listModels.mutateAsync(request)
      if (seq !== loadSeq.current) return
      if (res.ok) setModels({ status: 'loaded', models: res.models })
      else if (res.noList) setModels({ status: 'no_list' })
      else setModels({ status: 'error', error: res.error })
    } catch (err) {
      if (seq !== loadSeq.current) return
      const invalid = fieldError(err)
      if (invalid) setErrors((errs) => ({ ...errs, [invalid.field]: invalid.message }))
      setModels({ status: 'error', error: invalid ? "Couldn't load models. Fix the marked field." : ConnectError.from(err).rawMessage })
      loadedFor.current = ''
    }
  }

  // A saved provider's list loads with its saved key when the dialog opens.
  useEffect(() => {
    if (provider) loadModels()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, [])

  const set = (key: keyof FormState) => (e: ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    setForm((f) => ({ ...f, [key]: value }))
    setErrors((errs) => ({ ...errs, [key]: undefined }))
  }

  const changeVendor = (vendor: string) => {
    setForm((f) => ({ ...f, vendor }))
    setErrors({})
    setTestResult(undefined)
    setModels({ status: 'idle' })
    loadedFor.current = ''
    loadSeq.current++
  }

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
      setTestResult(await testProvider.mutateAsync(input()))
    } catch (err) {
      showError(err)
    }
  }

  const handleSave = async () => {
    setFormError('')
    try {
      const { provider: saved } = await saveProvider.mutateAsync(input())
      toastManager.add({ type: 'success', title: `Saved ${saved?.name}` })
      onClose()
    } catch (err) {
      showError(err)
    }
  }

  const keyPlaceholder = clearKey
    ? 'Saved key will be cleared'
    : provider?.hasApiKey ? 'Unchanged' : compatible ? 'Optional' : ''

  const modelStatus = (() => {
    switch (models.status) {
      case 'idle':
        return <span className="text-muted-foreground">{compatible ? 'Enter the endpoint to load the model list.' : 'Enter the API key to load the model list.'}</span>
      case 'loading':
        return <span className="text-muted-foreground">Loading models...</span>
      case 'loaded':
        return <span className="text-muted-foreground">{models.models.length} model{models.models.length === 1 ? '' : 's'}</span>
      case 'no_list':
        return <span className="text-muted-foreground">{NO_LIST_NOTE}</span>
      case 'error':
        return <span className="text-destructive">{models.error}</span>
    }
  })()
  const modelItems = models.status === 'loaded' ? models.models : []

  const errorText = (key: keyof FormState) => errors[key] && <p className="text-xs text-destructive">{errors[key]}</p>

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
            <DialogTitle>{provider ? `Edit ${provider.name}` : 'Add AI provider'}</DialogTitle>
            <DialogDescription>
              The key stays on this computer and is sent only to the provider.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ai-vendor">Provider</Label>
              <Select value={form.vendor} onValueChange={(v) => v && changeVendor(v)} disabled={!!provider}>
                <SelectTrigger id="ai-vendor" aria-invalid={errors.vendor ? true : undefined}>
                  <SelectValue>{AI_VENDOR_LABELS[form.vendor] ?? form.vendor}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(provider ? [provider.vendor] : vendors).map((vendor) => (
                    <SelectItem key={vendor} value={vendor}>{AI_VENDOR_LABELS[vendor] ?? vendor}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {errorText('vendor')}
            </div>

            {compatible && (
              <div className="space-y-1.5">
                <Label htmlFor="ai-base_url">Endpoint</Label>
                <Input
                  id="ai-base_url"
                  value={form.base_url}
                  placeholder="http://localhost:11434/v1"
                  onChange={set('base_url')}
                  onBlur={() => loadModels()}
                  aria-invalid={errors.base_url ? true : undefined}
                />
                {errorText('base_url')}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="ai-api_key">API key</Label>
              <Input
                id="ai-api_key"
                type="password"
                autoComplete="new-password"
                value={form.api_key}
                placeholder={keyPlaceholder}
                disabled={clearKey}
                onChange={set('api_key')}
                onBlur={() => loadModels()}
                aria-invalid={errors.api_key ? true : undefined}
              />
              {provider?.hasApiKey && (
                <button
                  type="button"
                  className="text-xs text-info-foreground hover:underline"
                  onClick={() => {
                    setClearKey((c) => !c)
                    setForm((f) => ({ ...f, api_key: '' }))
                  }}
                >
                  {clearKey ? 'Keep saved key' : 'Clear saved key'}
                </button>
              )}
              {provider?.apiKeyUnreadable && !clearKey && (
                <p className="text-xs text-warning-foreground">The saved key can't be read on this computer. Enter it again.</p>
              )}
              {errorText('api_key')}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ai-model">Model</Label>
              <div className="flex gap-2">
                <Autocomplete
                  items={modelItems}
                  value={form.model}
                  onValueChange={(model) => {
                    setForm((f) => ({ ...f, model }))
                    setErrors((errs) => ({ ...errs, model: undefined }))
                  }}
                  itemToStringValue={(m: AIModel) => m.id}
                  limit={100}
                  openOnInputClick
                >
                  <AutocompleteInput
                    id="ai-model"
                    placeholder="Pick from the list or type a model name"
                    autoComplete="off"
                    aria-invalid={errors.model ? true : undefined}
                  />
                  {modelItems.length > 0 && (
                    <AutocompletePopup>
                      <AutocompleteEmpty>No model in the list matches. The name you type is used as is.</AutocompleteEmpty>
                      <AutocompleteList>
                        {(m: AIModel) => (
                          <AutocompleteItem key={m.id} value={m}>
                            <span className="truncate">{m.id}</span>
                            {m.displayName && m.displayName !== m.id && (
                              <span className="ms-2 truncate text-xs text-muted-foreground">{m.displayName}</span>
                            )}
                          </AutocompleteItem>
                        )}
                      </AutocompleteList>
                    </AutocompletePopup>
                  )}
                </Autocomplete>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label="Refresh model list"
                  disabled={!canLoadModels || models.status === 'loading'}
                  onClick={() => loadModels(true)}
                >
                  <RefreshCw className={models.status === 'loading' ? 'animate-spin' : undefined} />
                </Button>
              </div>
              <p className="text-xs">{modelStatus}</p>
              {errorText('model')}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ai-name">Name</Label>
              <Input
                id="ai-name"
                value={form.name}
                placeholder={compatible ? endpointHost(form.base_url) || 'Same as the endpoint host' : AI_VENDOR_LABELS[form.vendor]}
                onChange={set('name')}
              />
            </div>

            {testResult && (
              testResult.ok ? (
                <div className="flex gap-2 rounded-lg border border-success/30 bg-success/10 p-3 text-sm text-success-foreground">
                  <CircleCheck size={16} className="mt-0.5 shrink-0" />
                  <span>Works · answered in {testResult.latencyMs < 100 ? 'under 0.1' : (testResult.latencyMs / 1000).toFixed(1)} s</span>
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
              {testProvider.isPending && <Loader2 className="animate-spin" />}
              Test
            </Button>
            <Button type="submit" disabled={busy}>
              {saveProvider.isPending && <Loader2 className="animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  )
}
