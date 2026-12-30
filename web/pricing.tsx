import { tr } from './i18n.js';
export const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 6,
});
export function price(value: number | null) {
  return value == null ? tr('未知') : value > 0 && value < 0.000001 ? '< $0.000001' : usd.format(value);
}
export function source(key?: string) {
  return key === 'model'
    ? tr('模型定价')
    : key === 'operation'
      ? tr('操作默认价')
      : key === 'unknown'
        ? tr('未配置价格')
        : tr('来源未记录');
}
export type Usage = {
  daily_used_usd: number;
  monthly_used_usd: number;
  daily_remaining_usd: number | null;
  monthly_remaining_usd: number | null;
  profiles?: Record<string, { daily_used_usd: number; monthly_used_usd: number }>;
  daily?: { date: string; used_usd: number }[];
};
export type Quote = {
  estimated_usd: number | null;
  price_source: string;
  budget?: Usage & { per_request_usd?: number; max_duration_seconds?: number };
  error_code?: string;
  error_field?: string;
};
export function Estimate({ quote: q }: { quote?: Quote }) {
  if (!q) return <p role="status">{tr('正在核对本地预算…')}</p>;
  const b = q.budget;
  return (
    <div className="estimate">
      <strong>
        {tr('每次提交估价')} {price(q.estimated_usd)}
      </strong>{' '}
      · {source(q.price_source)}
      {q.estimated_usd == null && <p>{tr('价格未知，服务商仍可能收费。')}</p>}
      {b && (
        <p>
          {b.per_request_usd != null && (
            <>
              {tr('单次上限')} {usd.format(b.per_request_usd)} ·{' '}
            </>
          )}
          {tr('今日剩余')}{' '}
          {b.daily_remaining_usd == null ? tr('未设上限') : usd.format(b.daily_remaining_usd)}{' '}
          {tr('· 本月剩余')}{' '}
          {b.monthly_remaining_usd == null ? tr('未设上限') : usd.format(b.monthly_remaining_usd)}
          {tr('（UTC）')}
        </p>
      )}
      {q.error_code && (
        <p className="notice error" role="alert">
          {q.error_code === 'price_unknown'
            ? tr('已启用金额上限，请先配置价格。')
            : q.error_field === 'duration' && b?.max_duration_seconds != null
              ? tr('时长超过 {} 秒上限，或当前模板无法控制时长。', b.max_duration_seconds)
              : tr('超出预算限制，请检查金额、数量或时长。')}
        </p>
      )}
      <small>{tr('预检不占额度，提交时重新核算。实际费用以服务商账单为准。')}</small>
    </div>
  );
}
