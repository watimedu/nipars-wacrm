'use client';

import { Copy, ExternalLink } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export interface DirectLoginTarget {
  title: string;
  email: string;
  url: string;
}

export function DirectLoginDialog({
  value,
  onClose,
}: {
  value: DirectLoginTarget | null;
  onClose: () => void;
}) {
  const t = useTranslations('Admin');

  const fullUrl =
    value && typeof window !== 'undefined'
      ? `${window.location.origin}${value.url}`
      : (value?.url ?? '');

  async function copyLink() {
    try {
      if (!fullUrl) return;
      await navigator.clipboard.writeText(fullUrl);
      toast.success(t('copied'));
    } catch {
      toast.error(t('clipboardBlocked'));
    }
  }

  function openHere() {
    if (!value) return;
    window.location.assign(value.url);
  }

  return (
    <Dialog open={!!value} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="bg-popover border-border sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {value?.title}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t('directLoginDesc')}
          </DialogDescription>
        </DialogHeader>
        {value && (
          <div className="space-y-3">
            <div className="space-y-1">
              <Label className="text-muted-foreground">{t('loginEmail')}</Label>
              <Input readOnly value={value.email} />
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">
                {t('directLoginLink')}
              </Label>
              <Input readOnly value={fullUrl} className="font-mono text-xs" />
            </div>
          </div>
        )}
        <DialogFooter className="bg-popover border-border gap-2">
          <Button variant="outline" onClick={() => void copyLink()}>
            <Copy className="h-4 w-4" />
            {t('directLoginCopy')}
          </Button>
          <Button onClick={openHere}>
            <ExternalLink className="h-4 w-4" />
            {t('directLoginOpen')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
