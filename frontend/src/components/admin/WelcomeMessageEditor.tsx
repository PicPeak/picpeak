import React from 'react';
import { HelpCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { WelcomeMessageContent } from '../common/WelcomeMessageContent';
import { clampCodePoints, WELCOME_MESSAGE_MAX } from '../../utils/textLength';

interface WelcomeMessageEditorProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  rows?: number;
}

export const WelcomeMessageEditor: React.FC<WelcomeMessageEditorProps> = ({
  value,
  onChange,
  placeholder,
  rows = 6
}) => {
  const { t } = useTranslation();
  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    onChange(clampCodePoints(e.target.value, WELCOME_MESSAGE_MAX));
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <textarea
          value={value}
          onChange={handleChange}
          placeholder={placeholder}
          rows={rows}
          className="w-full px-3 py-2 border border-line-strong bg-panel text-heading placeholder-faint rounded-lg focus:ring-2 focus:ring-accent focus:border-accent-dark transition-colors resize-none font-mono text-sm"
        />
        <div className="absolute top-2 right-2 text-faint" title={t('events.welcomeEditor.lineBreaksPreserved', 'Line breaks will be preserved in emails')}>
          <HelpCircle className="w-4 h-4" aria-hidden="true" />
        </div>
      </div>
      
      <div className="text-xs text-muted">
        {t('events.welcomeEditor.markdownHint', 'Formatting: **bold**, *italic*, [link text](https://…). Lines starting with “- ” or “1. ” become a list; a blank line starts a new paragraph.')}
      </div>

      {value && (
        <div className="mt-4">
          <p className="text-sm font-medium text-body mb-2">{t('events.welcomeEditor.preview', 'Preview:')}</p>
          {/* Rendered as the gallery renders it (issue 2701): centred, lists aligned. */}
          <div className="p-4 bg-subtle rounded-lg border border-line text-center">
            <WelcomeMessageContent source={value} className="text-sm text-body" data-testid="welcome-preview" />
          </div>
        </div>
      )}
    </div>
  );
};

WelcomeMessageEditor.displayName = 'WelcomeMessageEditor';
