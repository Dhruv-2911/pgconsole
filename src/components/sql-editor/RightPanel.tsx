import { cn } from '@/lib/utils'
import { Chat } from './Chat'
import { ContextPanel } from './ContextPanel'
import type { SelectedObject } from './SQLEditorLayout'
import type { PanelTab } from './hooks/useEditorTabs'
import type { ObjectType } from './ObjectTree'

interface RightPanelProps {
  open: boolean
  width: number
  activeTab: PanelTab
  onActiveTabChange: (tab: PanelTab) => void
  connectionId: string
  selectedObject: SelectedObject | null
  onInsertSQL: (sql: string) => void
  onRunSQL: (sql: string) => void
  onViewSchema: (schema: string, name: string, objectType: ObjectType, args?: string) => void
  selectedSchema?: string
  focus: string // the object the chat names with each message (describeFocus)
  initialPrompt?: { sql: string; action: 'explain' } | null
  onInitialPromptProcessed?: () => void
}

export function RightPanel({ open, width, activeTab, onActiveTabChange, connectionId, selectedObject, onInsertSQL, onRunSQL, onViewSchema, selectedSchema, focus, initialPrompt, onInitialPromptProcessed }: RightPanelProps) {
  // Hidden, not removed, while closed: the chat keeps its conversation
  return (
    <div style={{ width }} className={cn("flex-shrink-0 flex flex-col", !open && "hidden")}>
      <div className="h-8 px-2 flex items-center justify-center border-b border-border bg-muted/50">
        <div className="flex gap-1">
          <button
            type="button"
            onClick={() => onActiveTabChange('context')}
            className={cn(
              "px-3 py-1 text-xs font-medium",
              activeTab === 'context'
                ? "text-foreground border-b-2 border-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            Context
          </button>
          <button
            type="button"
            onClick={() => onActiveTabChange('chat')}
            className={cn(
              "px-3 py-1 text-xs font-medium",
              activeTab === 'chat'
                ? "text-foreground border-b-2 border-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            Chat
          </button>
        </div>
      </div>
      {open && activeTab === 'context' && (
        <div className="flex-1 flex flex-col min-h-0">
          <ContextPanel connectionId={connectionId} selectedObject={selectedObject} onViewSchema={onViewSchema} />
        </div>
      )}
      {/* The chat stays mounted on the Context tab too, so switching back finds its conversation */}
      <div className={cn("flex-1 flex flex-col min-h-0", activeTab !== 'chat' && "hidden")}>
        <Chat connectionId={connectionId} onInsertSQL={onInsertSQL} onRunSQL={onRunSQL} selectedSchema={selectedSchema} focus={focus} initialPrompt={initialPrompt} onInitialPromptProcessed={onInitialPromptProcessed} />
      </div>
    </div>
  )
}
