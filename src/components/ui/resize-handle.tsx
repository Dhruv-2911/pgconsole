import { cn } from '@/lib/utils'

interface ResizeHandleProps {
  direction: 'horizontal' | 'vertical'
  isDragging?: boolean
  onMouseDown: (e: React.MouseEvent) => void
}

export function ResizeHandle({ direction, isDragging, onMouseDown }: ResizeHandleProps) {
  const isHorizontal = direction === 'horizontal'

  return (
    <div
      onMouseDown={onMouseDown}
      className={cn(
        'flex items-center justify-center shrink-0',
        'bg-muted hover:bg-border active:bg-border',
        isDragging && 'bg-border',
        isHorizontal
          ? 'h-1.5 border-y border-border cursor-row-resize'
          : 'w-1.5 border-x border-border cursor-col-resize'
      )}
    >
      <div
        className={cn(
          'bg-muted-foreground/50 rounded-full',
          isHorizontal ? 'w-8 h-0.5' : 'h-8 w-0.5'
        )}
      />
    </div>
  )
}
