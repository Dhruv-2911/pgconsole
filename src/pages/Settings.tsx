import { useNavigate } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ServersSection } from '@/components/settings/ServersSection'
import { AIProvidersSection } from '@/components/settings/AIProvidersSection'
import { AppearanceSection } from '@/components/settings/AppearanceSection'
import { ToolsSection } from '@/components/settings/ToolsSection'
import { useSetting } from '@/hooks/useSetting'

interface SettingsProps {
  connectionId: string
}

export default function Settings({ connectionId }: SettingsProps) {
  const navigate = useNavigate()
  const { mode, isLoading } = useSetting()

  return (
    <div className="flex-1 bg-background text-foreground overflow-auto">
      <div className="p-8">
        <Button
          variant="ghost"
          onClick={() => navigate(connectionId ? `/?connectionId=${connectionId}` : '/')}
          className="-ml-2 mb-4"
        >
          <ArrowLeft />
          Back to editor
        </Button>
        <h1 className="text-3xl font-bold mb-8">Settings</h1>

        {isLoading ? null : mode === 'settings' ? (
          <div className="space-y-12">
            <ServersSection />
            <AIProvidersSection />
            {window.pgconsoleDesktop && <ToolsSection />}
            <AppearanceSection />
          </div>
        ) : (
          <div className="space-y-12">
            <p className="text-muted-foreground">
              Settings are managed by pgconsole.toml. See the{' '}
              <a
                href="https://docs.pgconsole.com/configuration/config"
                target="_blank"
                rel="noopener noreferrer"
                className="text-info-foreground hover:underline"
              >
                configuration reference
              </a>
              .
            </p>
            <AppearanceSection />
          </div>
        )}
      </div>
    </div>
  )
}
