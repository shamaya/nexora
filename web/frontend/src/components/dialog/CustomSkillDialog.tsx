import { CircleAlert, FileArchive, FolderUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { customSkillApi } from '@/api';
import type { CustomSkill } from '@/api/resources';
import { Alert, AlertDescription } from '@/components/ui/alert.tsx';
import { Button } from '@/components/ui/button.tsx';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog.tsx';
import { Field, FieldContent, FieldDescription, FieldLabel } from '@/components/ui/field.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Progress } from '@/components/ui/progress.tsx';
import { Spinner } from '@/components/ui/spinner.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { useTranslation } from '@/i18n/useI18n';
import { extractSkillZip } from '@/lib/skillZip';

interface Props {
	open: boolean;
	/** `null` creates; otherwise edits this entry. */
	editing: CustomSkill | null;
	onOpenChange: (open: boolean) => void;
	onSaved: () => void;
}

/** Creates a text or folder skill, and edits text skills in place. */
export function CustomSkillDialog({ open, editing, onOpenChange, onSaved }: Props) {
	const { t } = useTranslation();
	const [tab, setTab] = useState<'text' | 'upload'>('text');
	const [name, setName] = useState('');
	const [description, setDescription] = useState('');
	const [markdown, setMarkdown] = useState('');
	const [files, setFiles] = useState<File[]>([]);
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<number | null>(null);
	const [error, setError] = useState<string | null>(null);
	const folderInput = useRef<HTMLInputElement>(null);
	const zipInput = useRef<HTMLInputElement>(null);

	const filesOnly = editing?.kind === 'files';

	useEffect(() => {
		if (!open) return;
		setTab(filesOnly ? 'upload' : 'text');
		setName(editing?.name ?? '');
		setDescription(editing?.description ?? '');
		setMarkdown('');
		setFiles([]);
		setError(null);
		setProgress(null);
		if (editing && editing.kind === 'text') {
			let current = true;
			customSkillApi
				.get(editing.id)
				.then((detail) => {
					if (current) setMarkdown(detail.markdown ?? '');
				})
				.catch(() => {
					// The client already surfaced the failure.
				});
			return () => {
				current = false;
			};
		}
	}, [open, editing, filesOnly]);

	const pickZip = async (picked: File | undefined) => {
		if (!picked) return;
		setError(null);
		setProgress(null);
		try {
			setFiles(await extractSkillZip(picked, t));
		} catch (e) {
			setFiles([]);
			setError((e as Error).message);
		}
	};

	const handleSave = async () => {
		setError(null);
		setBusy(true);
		try {
			if (editing) {
				if (editing.kind === 'files') {
					await customSkillApi.update(editing.id, { description });
				} else {
					if (!name.trim()) throw new Error(t('customResources.nameRequired'));
					if (!markdown.trim()) {
						throw new Error(t('customResources.markdownRequired'));
					}
					await customSkillApi.update(editing.id, {
						name: name.trim(),
						description,
						markdown,
					});
				}
			} else if (tab === 'text') {
				if (!name.trim()) throw new Error(t('customResources.nameRequired'));
				if (!markdown.trim()) {
					throw new Error(t('customResources.markdownRequired'));
				}
				await customSkillApi.createText({
					name: name.trim(),
					description,
					markdown,
				});
			} else {
				if (files.length === 0) {
					throw new Error(t('customResources.filesRequired'));
				}
				setProgress(0);
				await customSkillApi.upload(files, {
					description,
					displayName: name.trim(),
					onProgress: ({ loaded, total }) =>
						setProgress(total ? Math.round((loaded / total) * 100) : 0),
				});
			}
			onSaved();
			onOpenChange(false);
		} catch (e) {
			setError((e as Error).message);
			setProgress(null);
		} finally {
			setBusy(false);
		}
	};

	const uploadRoot = files[0]?.webkitRelativePath.split('/')[0] ?? '';

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>
						{t(
							editing
								? 'customResources.editSkill'
								: 'customResources.createSkill',
						)}
					</DialogTitle>
					<DialogDescription>
						{t('customResources.skillDescription')}
					</DialogDescription>
				</DialogHeader>

				{filesOnly ? (
					<div className="flex flex-col gap-y-4">
						<Alert>
							<CircleAlert />
							<AlertDescription>
								{t('customResources.filesEditHint')}
							</AlertDescription>
						</Alert>
						<Field>
							<FieldContent>
								<FieldLabel>{t('customResources.name')}</FieldLabel>
							</FieldContent>
							<Input value={editing.name} disabled />
						</Field>
						<Field>
							<FieldContent>
								<FieldLabel htmlFor="custom-skill-description">
									{t('customResources.skillDesc')}
								</FieldLabel>
							</FieldContent>
							<Textarea
								id="custom-skill-description"
								value={description}
								onChange={(e) => setDescription(e.target.value)}
							/>
						</Field>
					</div>
				) : (
					<Tabs value={tab} onValueChange={(value) => setTab(value as 'text' | 'upload')}>
						{!editing && (
							<TabsList className="w-full">
								<TabsTrigger value="text" className="flex-1">
									{t('customResources.textMode')}
								</TabsTrigger>
								<TabsTrigger value="upload" className="flex-1">
									{t('customResources.uploadMode')}
								</TabsTrigger>
							</TabsList>
						)}

						<TabsContent value="text" className="flex flex-col gap-y-3 pt-4">
							<Field>
								<FieldContent>
									<FieldLabel htmlFor="custom-skill-name">
										{t('customResources.name')}
									</FieldLabel>
								</FieldContent>
								<Input
									id="custom-skill-name"
									value={name}
									onChange={(e) => setName(e.target.value)}
									placeholder="my-skill"
								/>
							</Field>
							<Field>
								<FieldContent>
									<FieldLabel htmlFor="custom-skill-desc">
										{t('customResources.skillDesc')}
									</FieldLabel>
								</FieldContent>
								<Input
									id="custom-skill-desc"
									value={description}
									onChange={(e) => setDescription(e.target.value)}
								/>
							</Field>
							<Field>
								<FieldContent>
									<FieldLabel htmlFor="custom-skill-markdown">
										{t('customResources.skillContent')}
									</FieldLabel>
									<FieldDescription>
										{t('customResources.skillContentHint')}
									</FieldDescription>
								</FieldContent>
								<Textarea
									id="custom-skill-markdown"
									className="min-h-56 font-mono text-xs"
									value={markdown}
									onChange={(e) => setMarkdown(e.target.value)}
									placeholder={'---\nname: my-skill\ndescription: ...\n---\n\n# 说明'}
								/>
							</Field>
						</TabsContent>

						<TabsContent value="upload" className="pt-4">
							<input
								ref={folderInput}
								type="file"
								className="hidden"
								{...({
									webkitdirectory: '',
									directory: '',
								} as Record<string, string>)}
								onChange={(e) => {
									setFiles(Array.from(e.target.files ?? []));
									setError(null);
								}}
							/>
							<input
								ref={zipInput}
								type="file"
								accept=".zip,application/zip"
								className="hidden"
								onChange={(e) => {
									void pickZip(e.target.files?.[0]);
									e.target.value = '';
								}}
							/>
							{files.length === 0 ? (
								<div className="flex flex-col items-center gap-y-3 py-10">
									<FolderUp className="size-8 text-muted-foreground" />
									<p className="text-sm text-muted-foreground">
										{t('customResources.pickFolderHint')}
									</p>
									<div className="flex items-center gap-x-2">
										<Button onClick={() => folderInput.current?.click()}>
											<FolderUp />
											{t('customResources.pickFolder')}
										</Button>
										<Button
											variant="outline"
											onClick={() => zipInput.current?.click()}
										>
											<FileArchive />
											{t('customResources.pickZip')}
										</Button>
									</div>
								</div>
							) : (
								<div className="flex flex-col gap-y-2 rounded-lg border border-border p-3">
									<span className="text-sm font-medium">{uploadRoot}</span>
									<span className="text-xs text-muted-foreground">
										{t('customResources.fileCount', { count: files.length })}
									</span>
									<div className="flex items-center gap-x-2">
										<Button
											size="sm"
											variant="ghost"
											onClick={() => folderInput.current?.click()}
										>
											{t('customResources.pickFolder')}
										</Button>
										<Button
											size="sm"
											variant="ghost"
											onClick={() => zipInput.current?.click()}
										>
											{t('customResources.pickZip')}
										</Button>
									</div>
								</div>
							)}
						</TabsContent>
					</Tabs>
				)}

				{progress !== null && <Progress value={progress} />}
				{error && (
					<Alert variant="destructive">
						<CircleAlert />
						<AlertDescription>{error}</AlertDescription>
					</Alert>
				)}

				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
						{t('common.cancel')}
					</Button>
					<Button onClick={handleSave} disabled={busy}>
						{busy && <Spinner />}
						{t(editing ? 'common.save' : 'common.create')}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
