import { useRef, useCallback } from 'react'
import { X } from 'lucide-react'
import { Button } from './button'
import { cn } from '@/lib/utils'

export interface TabBarItem {
  id: string
  label: string
  className?: string
}

interface TabBarProps {
  tabs: TabBarItem[]
  activeTabId: string | null
  onTabSelect: (id: string) => void
  // Gives each tab a close button, named "<closeLabel> <label>", and closes it on middle-click
  onTabClose?: (id: string) => void
  closeLabel?: string
  className?: string
}

export function TabBar({ tabs, activeTabId, onTabSelect, onTabClose, closeLabel = 'Close', className }: TabBarProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null)

  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (scrollContainerRef.current) {
      e.preventDefault()
      scrollContainerRef.current.scrollLeft += e.deltaY
    }
  }, [])

  return (
    <div
      ref={scrollContainerRef}
      className={cn(
        "flex items-center min-w-0 overflow-x-auto [&::-webkit-scrollbar]:hidden",
        className
      )}
      onWheel={handleWheel}
    >
      {tabs.map((tab) => (
        <div
          key={tab.id}
          className={cn(
            'group relative flex items-center gap-1 h-7 px-2 cursor-pointer text-xs shrink-0',
            activeTabId === tab.id
              ? 'text-foreground'
              : 'text-muted-foreground hover:text-foreground',
            tab.className
          )}
          onClick={() => onTabSelect(tab.id)}
          onMouseDown={onTabClose && ((e) => {
            if (e.button === 1) {
              e.preventDefault()
              onTabClose(tab.id)
            }
          })}
        >
          {tab.label}
          {onTabClose && (
            <Button
              variant="ghost"
              aria-label={`${closeLabel} ${tab.label}`}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 shrink-0 !size-4 !min-h-0 !p-0 !rounded-sm"
              onClick={(e) => {
                e.stopPropagation()
                onTabClose(tab.id)
              }}
            >
              <X className="size-3" />
            </Button>
          )}
          {activeTabId === tab.id && (
            <div className="absolute bottom-0 left-1 right-1 h-0.5 bg-blue-500 rounded-full" />
          )}
        </div>
      ))}
    </div>
  )
}
