import type { FunctionArgument } from '@/lib/sql/parse-function-args'

interface FunctionArgumentListProps {
  arguments: FunctionArgument[]
}

export function FunctionArgumentList({ arguments: args }: FunctionArgumentListProps) {
  if (args.length === 0) {
    return <span className="text-sm text-muted-foreground">No arguments</span>
  }

  return (
    <div className="flex flex-col gap-0.5">
      {args.map((arg, index) => (
        <div
          key={arg.name || `arg_${index}`}
          className="flex items-center gap-1.5 text-sm"
        >
          <span className="font-medium text-foreground">
            {arg.name || `$${index + 1}`}
          </span>
          <span className="px-1.5 py-0.5 bg-muted rounded text-muted-foreground">{arg.type}</span>
          {arg.mode && <span className="text-muted-foreground">({arg.mode})</span>}
          {arg.defaultValue && (
            <span className="text-muted-foreground">= {arg.defaultValue}</span>
          )}
        </div>
      ))}
    </div>
  )
}
