import { useState } from 'react';

import { customMcpApi } from '@/api';
import type { CustomMCP } from '@/api/resources';
import type { MCPClient } from '@/api/types';
import { MCPConfigForm } from '@/components/dialog/MCPConfigForm.tsx';
import { Button } from '@/components/ui/button.tsx';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog.tsx';
import { Spinner } from '@/components/ui/spinner.tsx';
import { useTranslation } from '@/i18n/useI18n';

const FORM_ID = 'custom-mcp-form';

interface Props {
	open: boolean;
	/** `null` creates; otherwise edits this entry. */
	editing: CustomMCP | null;
	onOpenChange: (open: boolean) => void;
	onSaved: () => void;
}

/** Creates or edits a user-level custom MCP from the same config form. */
export function CustomMCPDialog({ open, editing, onOpenChange, onSaved }: Props) {
	const { t } = useTranslation();
	const [busy, setBusy] = useState(false);

	const handleSave = async (clients: MCPClient[]) => {
		if (clients.length === 0) return;
		if (editing) {
			const client = clients[0];
			await customMcpApi.update(editing.id, {
				name: client.name,
				config: client,
			});
		} else {
			for (const client of clients) {
				await customMcpApi.create({ name: client.name, config: client });
			}
		}
		onSaved();
		onOpenChange(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>
						{t(
							editing
								? 'customResources.editMCP'
								: 'customResources.createMCP',
						)}
					</DialogTitle>
					<DialogDescription>
						{t('customResources.mcpDescription')}
					</DialogDescription>
				</DialogHeader>

				<div className="max-h-[60vh] overflow-y-auto pr-1">
					<MCPConfigForm
						key={editing?.id ?? 'new'}
						formId={FORM_ID}
						initial={editing?.config}
						onAdd={handleSave}
						onBusyChange={setBusy}
					/>
				</div>

				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{t('common.cancel')}
					</Button>
					<Button type="submit" form={FORM_ID} disabled={busy}>
						{busy && <Spinner />}
						{t(editing ? 'common.save' : 'common.create')}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
