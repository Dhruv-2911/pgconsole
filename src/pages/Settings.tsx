import { useNavigate } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ServersSection } from '@/components/settings/ServersSection'
import { AIProvidersSection } from '@/components/settings/AIProvidersSection'
import { useSetting } from '@/hooks/useSetting'

interface SettingsProps {
  connectionId: string
}

export default function Settings({ connectionId }: SettingsProps) {
  const navigate = useNavigate()
  const { mode, isLoading } = useSetting()

  return (
    <div className="flex-1 bg-white text-gray-900 overflow-auto">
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
          </div>
        ) : (
          <p className="text-gray-600">
            Settings are managed by pgconsole.toml. See the{' '}
            <a
              href="https://docs.pgconsole.com/configuration/config"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-500 hover:underline"
            >
              configuration reference
            </a>
            .
          </p>
        )}
      </div>
    </div>
  )
}
