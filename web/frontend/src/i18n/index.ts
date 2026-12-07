import i18n from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { initReactI18next } from 'react-i18next';

import enTranslations from './locales/en.json';
import zhTranslations from './locales/zh.json';

/**
 * 平台新页面的文案放在 `locales/pages/<page>.{zh,en}.json`，每个文件
 * 只有一个顶层命名空间（如 `agentsPage`），因此浅合并不会互相覆盖。
 * 用 glob 自动收集，新增页面不需要再改这个文件。
 */
const pageLocales = import.meta.glob<{ default: Record<string, unknown> }>(
	'./locales/pages/*.json',
	{ eager: true },
);

function collectPageTranslations(suffix: string): Record<string, unknown> {
	const merged: Record<string, unknown> = {};
	for (const [path, mod] of Object.entries(pageLocales)) {
		if (!path.endsWith(suffix)) continue;
		Object.assign(merged, mod.default ?? {});
	}
	return merged;
}

i18n.use(LanguageDetector)
	.use(initReactI18next)
	.init({
		resources: {
			en: { translation: { ...enTranslations, ...collectPageTranslations('.en.json') } },
			zh: { translation: { ...zhTranslations, ...collectPageTranslations('.zh.json') } },
		},
		fallbackLng: 'en',
		interpolation: {
			escapeValue: false,
		},
		detection: {
			order: ['localStorage', 'navigator'],
			caches: ['localStorage'],
		},
	});

export default i18n;
