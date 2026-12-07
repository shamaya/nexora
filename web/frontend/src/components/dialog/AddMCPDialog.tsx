import { CircleAlert, PlusCircle } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';

import type { MCPClient } from '@/api';
import { MCPConfigForm } from '@/components/dialog/MCPConfigForm.tsx';
import { Alert, AlertDescription } from '@/components/ui/alert.tsx';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Checkbox } from '@/components/ui/checkbox.tsx';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from '@/components/ui/dialog.tsx';
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from '@/components/ui/empty.tsx';
import {
	Item,
	ItemContent,
	ItemDescription,
	ItemGroup,
	ItemMedia,
	ItemTitle,
} from '@/components/ui/item.tsx';
import { Spinner } from '@/components/ui/spinner.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx';
import { useCustomMCPs } from '@/hooks/useCustomMCPs.ts';
import { useMCPs } from '@/hooks/useMCPs.ts';
import { useTranslation } from '@/i18n/useI18n';

/** Ties the footer's submit button to the form in the other tab. */
const CONFIG_FORM_ID = 'add-mcp-config-form';

interface Props {
	children: ReactNode;
	/** Names already in this workspace, which cannot be picked again. */
	present: Set<string>;
	onAdd: (mcps: MCPClient[]) => Promise<void>;
	onAddFromLibrary: (mcpIds: string[]) => Promise<void>;
}

/**
 * Adds MCPs to a workspace, either from the ones already installed or by
 * pasting a configuration.
 *
 * Two tabs rather than a chooser screen: the paths are peers, and a chooser
 * makes picking wrong cost a round trip back. Installed comes first because
 * reusing something already configured is the common case — pasting a
 * config in is what you do once, per MCP, ever.
 *
 * The body is a fixed height and the footer sits outside the tabs, so
 * switching tabs moves nothing except the content between them.
 */
export function AddMCPDialog({ children, present, onAdd, onAddFromLibrary }: Props) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [tab, setTab] = useState('installed');
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const { mcps, loading } = useMCPs();
	const { mcps: customMcps, loading: customLoading } = useCustomMCPs();

	const selectable = mcps.filter((mcp) => !present.has(mcp.name));
	// Custom entries never shadow a hub-installed MCP with the same name:
	// adding both would collide in the workspace.
	const customSelectable = customMcps.filter(
		(mcp) =>
			!present.has(mcp.name) && !mcps.some((library) => library.name === mcp.name),
	);
	const loadingAll = loading || customLoading;

	const toggle = (key: string) => {
		setPicked((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const close = () => {
		setOpen(false);
		setPicked(new Set());
		setError(null);
	};

	const handleAddPicked = async () => {
		setBusy(true);
		setError(null);
		try {
			const libraryIds = [...picked]
				.filter((key) => key.startsWith('lib:'))
				.map((key) => key.slice(4));
			const customIds = [...picked]
				.filter((key) => key.startsWith('custom:'))
				.map((key) => key.slice(7));
			const clients = customIds
				.map((id) => customMcps.find((mcp) => mcp.id === id)?.config)
				.filter((client): client is MCPClient => Boolean(client));

			const errors: string[] = [];
			if (libraryIds.length) {
				try {
					await onAddFromLibrary(libraryIds);
				} catch (e) {
					errors.push((e as Error).message);
				}
			}
			if (clients.length) {
				try {
					await onAdd(clients);
				} catch (e) {
					errors.push((e as Error).message);
				}
			}
			if (errors.length) {
				setError(errors.join('\n'));
				return;
			}
			close();
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
			<DialogTrigger asChild>{children}</DialogTrigger>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>{t('panel.mcp.add')}</DialogTitle>
					<DialogDescription>{t('panel.mcp.addDescription')}</DialogDescription>
				</DialogHeader>

				<Tabs value={tab} onValueChange={setTab}>
					<TabsList className="w-full">
						<TabsTrigger value="installed" className="flex-1">
							{t('panel.mcp.fromInstalled')}
						</TabsTrigger>
						<TabsTrigger value="configure" className="flex-1">
							{t('panel.mcp.fromConfig')}
						</TabsTrigger>
					</TabsList>

					{/* Fixed height on the shared container rather than per
					    tab, so the dialog does not resize as you switch. */}
					<div className="mt-4 h-80 overflow-y-auto scroll-fade">
						<TabsContent value="installed">
							{loadingAll ? (
								<div className="flex justify-center py-10">
									<Spinner />
								</div>
							) : mcps.length + customMcps.length === 0 ? (
								<Empty className="border-none py-10">
									<EmptyHeader>
										<EmptyMedia variant="icon">
											<PlusCircle />
										</EmptyMedia>
										<EmptyTitle>
											{t('panel.mcp.installedEmptyTitle')}
										</EmptyTitle>
										<EmptyDescription>
											{t('panel.mcp.installedEmptyDescription')}
										</EmptyDescription>
									</EmptyHeader>
								</Empty>
							) : (
								<ItemGroup className="gap-1">
									{mcps.map((mcp) => {
										const key = `lib:${mcp.id}`;
										const already = present.has(mcp.name);
										return (
											<Item key={key} data-disabled={already || undefined}>
												{/* self-center overrides the base
												    class, which top-aligns media
												    once a description is present. */}
												<Checkbox
													checked={already || picked.has(key)}
													disabled={already}
													onCheckedChange={() => toggle(key)}
												/>

												<ItemMedia>
													<Avatar className="rounded-md">
														<AvatarImage
															src={mcp.icon_url ?? undefined}
															alt={mcp.display_name || mcp.name}
															loading="lazy"
														/>
														<AvatarFallback className="rounded-md">
															{(mcp.display_name || mcp.name)
																.slice(0, 1)
																.toUpperCase()}
														</AvatarFallback>
													</Avatar>
												</ItemMedia>
												<ItemContent>
													<ItemTitle>
														<span className="font-medium">
															{mcp.display_name || mcp.name}
														</span>
														{mcp.author && (
															<span className="text-xs text-muted-foreground">
																@{mcp.author}
															</span>
														)}
													</ItemTitle>
													<ItemDescription className="line-clamp-1">
														{mcp.description}
													</ItemDescription>
												</ItemContent>
											</Item>
										);
									})}
									{customSelectable.map((mcp) => {
										const key = `custom:${mcp.id}`;
										return (
											<Item key={key}>
												<Checkbox
													checked={picked.has(key)}
													onCheckedChange={() => toggle(key)}
												/>
												<ItemMedia>
													<Avatar className="rounded-md">
														<AvatarFallback className="rounded-md">
															{(mcp.display_name || mcp.name)
																.slice(0, 1)
																.toUpperCase()}
														</AvatarFallback>
													</Avatar>
												</ItemMedia>
												<ItemContent>
													<ItemTitle>
														<span className="font-medium">
															{mcp.display_name || mcp.name}
														</span>
														<Badge
															variant="secondary"
															className="rounded-full px-1.75 py-0.5 text-[10px] font-normal"
														>
															{t('customResources.customBadge')}
														</Badge>
													</ItemTitle>
													<ItemDescription className="line-clamp-1">
														{mcp.description}
													</ItemDescription>
												</ItemContent>
											</Item>
										);
									})}
								</ItemGroup>
							)}
						</TabsContent>

						<TabsContent value="configure">
							<MCPConfigForm
								formId={CONFIG_FORM_ID}
								onAdd={onAdd}
								onDone={close}
								onBusyChange={setBusy}
							/>
						</TabsContent>
					</div>
				</Tabs>

				{error && (
					<Alert variant="destructive">
						<CircleAlert />
						{/* One line per MCP that did not land, so the
						    joined message has to keep its newlines. */}
						<AlertDescription className="whitespace-pre-wrap">{error}</AlertDescription>
					</Alert>
				)}

				{/* Outside the tabs on purpose: the footer is the dialog's,
				    not either tab's, so its layout never shifts. */}
				<DialogFooter className="sm:justify-between">
					<span className="self-center text-xs text-muted-foreground">
						{tab === 'installed' && selectable.length + customSelectable.length > 0
							? t('common.selectedCount', {
									selected: picked.size,
									total: selectable.length + customSelectable.length,
								})
							: null}
					</span>
					<div className="flex items-center gap-x-2">
						<Button variant="ghost" onClick={close}>
							{t('common.cancel')}
						</Button>
						{tab === 'installed' ? (
							<Button onClick={handleAddPicked} disabled={picked.size === 0 || busy}>
								{busy ? <Spinner /> : <PlusCircle />}
								{t('common.add')}
							</Button>
						) : (
							<Button type="submit" form={CONFIG_FORM_ID} disabled={busy}>
								{busy ? <Spinner /> : <PlusCircle />}
								{t('common.add')}
							</Button>
						)}
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
