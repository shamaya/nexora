import { clsx, type ClassValue } from 'clsx';
import { t } from 'i18next';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}

// 与后端 server/agent_platform/auth.py 的 _MIN_PASSWORD_LEN / _PASSWORD_RE 保持一致
export const MIN_PASSWORD_LEN = 8;
export const PASSWORD_PATTERN = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).+$/;
export const PASSWORD_HINT = () =>
	t('common.passwordHint', '至少 8 位，包含大小写字母和数字');

export function validatePassword(password: string): string | null {
	if (password.length < MIN_PASSWORD_LEN) {
		return t('common.errorPasswordShort', '密码至少需要 8 位字符');
	}
	if (!PASSWORD_PATTERN.test(password)) {
		return t(
			'common.errorPasswordWeak',
			'密码必须同时包含大写字母、小写字母和数字',
		);
	}
	return null;
}
