import { Radio, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { tr } from './i18n.js';
import { badge, bands, Empty, Heading, type Kind, labels, type State } from './ui.js';

export function Overview({ data, onConfig }: { data: State; onConfig: () => void }) {
  const [capability, setCapability] = useState<Kind | 'all'>('all');
  const profiles = [...new Set(data.models.map((m) => m.profile))];
  const filtered =
    capability === 'all'
      ? data.models
      : data.models.filter((m) =>
          bands.find((x) => x.key === capability)?.ops.some((op) => op === m.capability),
        );
  return (
    <>
      <Heading
        overline="WORKSPACE / CAPABILITIES"
        title={tr('媒体能力总览')}
        action={
          <button type="button" className="primary" onClick={onConfig}>
            <Settings2 size={17} /> {tr('编辑接口配置')}
          </button>
        }
      >
        {tr('模型和凭据状态来自本地配置。实际调用权限请在“测试接口”中验证。')}
      </Heading>
      <section className="patchbay" aria-labelledby="route-heading">
        <div className="patch-heading">
          <div className="patch-icon">
            <Radio size={22} />
          </div>
          <div>
            <h2 id="route-heading">{tr('能力路由')}</h2>
            <p>{tr('{} 个接口配置 · {} 项模型能力', profiles.length, data.models.length)}</p>
          </div>
          <span className="local-chip">
            <i /> {tr('本机 MCP')}
          </span>
        </div>
        <fieldset className="matrix" aria-label={tr('按媒体能力筛选')}>
          {bands.map(({ key, label, icon: Icon, ops }) => {
            const entries = data.models.filter((m) => ops.some((op) => op === m.capability));
            const ready = entries.filter((m) => m.configured && m.enabled !== false).length;
            return (
              <button
                type="button"
                key={key}
                className={`band ${capability === key ? ' selected' : ''}`}
                aria-pressed={capability === key}
                onClick={() => setCapability(capability === key ? 'all' : key)}
              >
                <span className={`kind-icon ${key}`}>
                  <Icon size={20} />
                </span>
                <span className="band-label">
                  <strong>{label}</strong>
                  <small>{ops.map((x) => labels[x]).join(' · ')}</small>
                </span>
                <span className="band-count">
                  <b>{ready}</b>
                  <small>{tr('就绪')}</small>
                </span>
              </button>
            );
          })}
        </fieldset>
      </section>
      <section className="section" aria-labelledby="models-heading">
        <div className="section-head">
          <div>
            <p className="eyebrow">MODEL DIRECTORY</p>
            <h2 id="models-heading">{tr('模型目录')}</h2>
          </div>
          <span className="count">{tr('{} 项', filtered.length)}</span>
        </div>
        {filtered.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{tr('接口 / 模型')}</th>
                  <th>{tr('能力')}</th>
                  <th>{tr('本地状态')}</th>
                  <th>{tr('执行方式')}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((m) => (
                  <tr key={[m.profile, m.model, m.capability].join('|')}>
                    <td>
                      <strong>{m.profile}</strong>
                      <code>{m.model || tr('未指定模型')}</code>
                    </td>
                    <td>
                      {labels[m.capability] ?? m.capability}
                      {m.capability === 'image_to_image' && (
                        <small className="input-limit">{tr('最多 {} 张参考图', m.max_input_images)}</small>
                      )}
                    </td>
                    <td>
                      {m.enabled === false ? (
                        <span className="badge muted">{tr('已停用')}</span>
                      ) : (
                        badge(m.configured)
                      )}
                      {m.tags?.length ? <small className="model-tags">{m.tags.join(' · ')}</small> : null}
                    </td>
                    <td className="quiet">{m.async ? tr('异步任务') : tr('同步返回')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            action={
              <button type="button" className="secondary" onClick={onConfig}>
                {tr('去添加接口')}
              </button>
            }
          >
            {data.config
              ? tr('此类别还没有配置模型。')
              : tr('还没有接口配置。选择服务商预设或填写自定义 API 即可开始。')}
          </Empty>
        )}
      </section>
    </>
  );
}
