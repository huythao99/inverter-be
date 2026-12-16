import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Plus,
  Search,
  Trash2,
  UserCheck,
  Wrench,
  X,
} from 'lucide-react';
import {
  addTechnicianDevices,
  createTechnician,
  deleteTechnician,
  getTechnicianDevices,
  getTechnicians,
  removeTechnicianDevice,
  updateTechnician,
} from '../services/api';
import type {
  CmsTechnician,
  CmsTechnicianDevice,
  TechnicianLevel,
} from '../services/api';
import './Technicians.css';

const LEVEL: Record<TechnicianLevel, string> = {
  view: 'Chỉ xem',
  control: 'Xem + cài đặt',
};
const KIND: Record<string, string> = {
  inverter: 'Hòa lưới',
  charger: 'Bộ sạc',
  hybrid: 'Hybrid',
};
const SELF_ADDED = 'Kỹ thuật viên tự thêm';

const errText = (e: unknown, fallback: string) => {
  const m = (e as { response?: { data?: { message?: unknown } } })?.response
    ?.data?.message;
  return typeof m === 'string' ? m : Array.isArray(m) ? m.join(', ') : fallback;
};

const initial = (t: CmsTechnician) =>
  (t.name || t.email || '?').trim().charAt(0).toUpperCase();

/**
 * "Kỹ thuật viên": seller / installer accounts that monitor and service the
 * devices they sold. Role and devices are set here (customers are not asked).
 */
const Technicians: React.FC = () => {
  const [rows, setRows] = useState<CmsTechnician[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    email: '',
    name: '',
    phone: '',
    maxDevices: '500',
    level: 'control' as TechnicianLevel,
    note: '',
  });
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [q, setQ] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      setRows((await getTechnicians()).data);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const replace = (t: CmsTechnician) =>
    setRows((rs) => rs.map((r) => (r.id === t.id ? t : r)));

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFormError('');
    try {
      const t = (
        await createTechnician({
          email: form.email.trim(),
          name: form.name.trim() || undefined,
          phone: form.phone.trim() || undefined,
          maxDevices: Number(form.maxDevices),
          level: form.level,
          note: form.note.trim() || undefined,
        })
      ).data;
      setRows((rs) => [t, ...rs]);
      setForm({
        email: '',
        name: '',
        phone: '',
        maxDevices: '500',
        level: 'control',
        note: '',
      });
      setShowForm(false);
      setOpen(t.id);
    } catch (err) {
      setFormError(errText(err, 'Không tạo được'));
    } finally {
      setBusy(false);
    }
  };

  const patch = async (
    t: CmsTechnician,
    body: Parameters<typeof updateTechnician>[1],
  ) => {
    try {
      replace((await updateTechnician(t.id, body)).data);
    } catch (err) {
      alert(errText(err, 'Không lưu được'));
    }
  };

  const remove = async (t: CmsTechnician) => {
    await deleteTechnician(t.id);
    setConfirmDelete(null);
    setRows((rs) => rs.filter((r) => r.id !== t.id));
  };

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return rows;
    return rows.filter((t) =>
      [t.name, t.email, t.phone, t.note].some((x) =>
        (x ?? '').toLowerCase().includes(s),
      ),
    );
  }, [rows, q]);

  return (
    <div className="page tech-page">
      <div className="tech-header">
        <div>
          <h1>Kỹ thuật viên</h1>
          <p>
            Người bán / thợ lắp theo dõi và bảo hành máy đã bán. Gán máy theo mã
            ở đây (khách không cần đồng ý); máy chưa lắp tự hiện khi khách thêm
            vào app.
          </p>
        </div>
        <button
          className="btn btn-primary tech-nowrap"
          onClick={() => setShowForm(!showForm)}
        >
          <Plus size={16} /> Thêm kỹ thuật viên
        </button>
      </div>

      {showForm && (
        <div className="tech-card tech-create">
          <div className="tech-card-head">
            <h3>Cấp vai trò kỹ thuật viên</h3>
            <button
              className="btn-icon"
              onClick={() => setShowForm(false)}
              aria-label="Đóng"
            >
              <X size={18} />
            </button>
          </div>
          <form onSubmit={create} className="tech-grid">
            <label className="tech-field">
              <span>
                Email tài khoản app <b className="tech-req">*</b>
              </span>
              <input
                className="tech-input"
                type="email"
                placeholder="dai.ly@gmail.com"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
              />
            </label>
            <label className="tech-field">
              <span>Tên hiển thị cho khách</span>
              <input
                className="tech-input"
                placeholder="Đại lý Minh Phát"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <label className="tech-field">
              <span>SĐT bảo hành (khách thấy)</span>
              <input
                className="tech-input"
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
              />
            </label>
            <label className="tech-field">
              <span>Hạn mức (số máy)</span>
              <input
                className="tech-input"
                type="number"
                min={1}
                value={form.maxDevices}
                onChange={(e) =>
                  setForm({ ...form, maxDevices: e.target.value })
                }
              />
            </label>
            <label className="tech-field">
              <span>Quyền</span>
              <select
                className="tech-input"
                value={form.level}
                onChange={(e) =>
                  setForm({ ...form, level: e.target.value as TechnicianLevel })
                }
              >
                <option value="control">{LEVEL.control}</option>
                <option value="view">{LEVEL.view}</option>
              </select>
            </label>
            <label className="tech-field">
              <span>Ghi chú</span>
              <input
                className="tech-input"
                value={form.note}
                onChange={(e) => setForm({ ...form, note: e.target.value })}
              />
            </label>
            {formError && (
              <p className="tech-alert tech-alert-err tech-span">{formError}</p>
            )}
            <div className="tech-span tech-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowForm(false)}
              >
                Huỷ
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !form.email.trim()}
              >
                <UserCheck size={16} /> {busy ? 'Đang lưu...' : 'Cấp vai trò'}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="tech-card">
        <div className="tech-toolbar">
          <div className="tech-search">
            <Search size={16} />
            <input
              placeholder="Tìm tên, email, SĐT…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="tech-input"
            />
          </div>
          <span className="tech-muted">{rows.length} kỹ thuật viên</span>
        </div>

        {loading ? (
          <div className="loading">Đang tải...</div>
        ) : shown.length === 0 ? (
          <div className="tech-empty">
            {rows.length
              ? 'Không có kỹ thuật viên nào khớp.'
              : 'Chưa có kỹ thuật viên nào.'}
          </div>
        ) : (
          <div className="tech-table-wrap">
            <table className="tech-table">
              <thead>
                <tr>
                  <th>Kỹ thuật viên</th>
                  <th>SĐT bảo hành</th>
                  <th>Máy / hạn mức</th>
                  <th>Quyền</th>
                  <th>Trạng thái</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((t) => {
                  const isOpen = open === t.id;
                  const pct = Math.min(
                    100,
                    Math.round((t.used / Math.max(1, t.maxDevices)) * 100),
                  );
                  return (
                    <React.Fragment key={t.id}>
                      <tr
                        className={
                          isOpen ? 'tech-row tech-row-open' : 'tech-row'
                        }
                      >
                        <td>
                          <div className="tech-person">
                            <span className="tech-avatar">{initial(t)}</span>
                            <div className="tech-person-text">
                              <div className="tech-name">
                                {t.name || t.email}
                              </div>
                              {t.name && (
                                <div className="tech-muted">{t.email}</div>
                              )}
                              {t.note && (
                                <div className="tech-muted tech-note">
                                  {t.note}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td>
                          <input
                            className="tech-input tech-inline"
                            defaultValue={t.phone ?? ''}
                            placeholder="Chưa có"
                            onBlur={(e) => {
                              if (e.target.value.trim() !== (t.phone ?? ''))
                                void patch(t, { phone: e.target.value });
                            }}
                          />
                        </td>
                        <td>
                          <div className="tech-quota">
                            <span className="tech-used">{t.used}</span>
                            <span className="tech-muted">/</span>
                            <input
                              className="tech-input tech-inline tech-num"
                              type="number"
                              min={1}
                              defaultValue={t.maxDevices}
                              onBlur={(e) => {
                                const n = Number(e.target.value);
                                if (n !== t.maxDevices)
                                  void patch(t, { maxDevices: n });
                              }}
                            />
                          </div>
                          <div className="tech-bar">
                            <span
                              style={{ width: `${pct}%` }}
                              className={pct >= 90 ? 'tech-bar-full' : ''}
                            />
                          </div>
                        </td>
                        <td>
                          <select
                            className="tech-input tech-inline"
                            value={t.level}
                            onChange={(e) =>
                              void patch(t, {
                                level: e.target.value as TechnicianLevel,
                              })
                            }
                          >
                            <option value="control">{LEVEL.control}</option>
                            <option value="view">{LEVEL.view}</option>
                          </select>
                        </td>
                        <td>
                          <button
                            className={`tech-pill ${t.active ? 'tech-pill-on' : 'tech-pill-off'}`}
                            title={
                              t.active ? 'Bấm để tạm khoá' : 'Bấm để mở lại'
                            }
                            onClick={() => void patch(t, { active: !t.active })}
                          >
                            {t.active ? 'Đang hoạt động' : 'Tạm khoá'}
                          </button>
                        </td>
                        <td>
                          <div className="tech-row-actions">
                            <button
                              className={`btn btn-sm ${isOpen ? 'btn-primary' : 'btn-secondary'} tech-nowrap`}
                              onClick={() => setOpen(isOpen ? null : t.id)}
                            >
                              Thiết bị
                              {isOpen ? (
                                <ChevronDown size={14} />
                              ) : (
                                <ChevronRight size={14} />
                              )}
                            </button>
                            {confirmDelete === t.id ? (
                              <>
                                <button
                                  className="btn btn-sm tech-danger tech-nowrap"
                                  onClick={() => void remove(t)}
                                >
                                  Gỡ hẳn
                                </button>
                                <button
                                  className="btn-icon"
                                  onClick={() => setConfirmDelete(null)}
                                  aria-label="Huỷ"
                                >
                                  <X size={16} />
                                </button>
                              </>
                            ) : (
                              <button
                                className="btn-icon danger"
                                title="Gỡ vai trò và mọi thiết bị đã gán"
                                onClick={() => setConfirmDelete(t.id)}
                              >
                                <Trash2 size={16} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="tech-detail">
                          <td colSpan={6}>
                            <TechnicianDevices
                              tech={t}
                              onChanged={() => void load()}
                            />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

/** Devices of one technician: assign by id / range (optionally for one owner), remove one. */
const TechnicianDevices: React.FC<{
  tech: CmsTechnician;
  onChanged: () => void;
}> = ({ tech, onChanged }) => {
  const [items, setItems] = useState<CmsTechnicianDevice[] | null>(null);
  const [ids, setIds] = useState('');
  const [note, setNote] = useState('');
  const [owner, setOwner] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');

  const load = async () => setItems((await getTechnicianDevices(tech.id)).data);
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tech.id]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = (
        await addTechnicianDevices(tech.id, {
          ids,
          note: note.trim() || undefined,
          owner: owner.trim() || undefined,
        })
      ).data;
      const parts = [`Đã gán ${r.added} thiết bị`];
      if (r.ownerChanged)
        parts.push(`${r.ownerChanged} đã có, đổi sang chủ máy này`);
      if (r.existing) parts.push(`${r.existing} đã có từ trước`);
      if (r.notInstalledYet.length)
        parts.push(
          `${r.notInstalledYet.length} chưa lắp (sẽ tự hiện khi khách thêm)`,
        );
      if (r.notOwnedBy.length)
        parts.push(
          `chủ này chưa có: ${r.notOwnedBy.join(', ')} (sẽ tự hiện khi chủ này thêm)`,
        );
      if (r.sharedIds.length)
        parts.push(
          `CHÚ Ý: ${r.sharedIds.join(', ')} đang có ở nhiều tài khoản, kỹ thuật viên thấy hết. Gán lại kèm userId chủ máy để chỉ thấy đúng máy`,
        );
      if (r.invalid.length)
        parts.push(`bỏ qua mã sai: ${r.invalid.join(', ')}`);
      setMsg({ ok: r.sharedIds.length === 0, text: parts.join(' · ') });
      setIds('');
      await load();
      onChanged();
    } catch (err) {
      setMsg({ ok: false, text: errText(err, 'Không gán được') });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (d: CmsTechnicianDevice) => {
    await removeTechnicianDevice(d.assignmentId);
    await load();
    onChanged();
  };

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!items || !s) return items ?? [];
    return items.filter((d) =>
      [d.deviceId, d.ownerEmail, d.ownerUid, d.assignedOwnerUid, d.note].some(
        (x) => (x ?? '').toLowerCase().includes(s),
      ),
    );
  }, [items, q]);

  return (
    <div className="tech-detail-body">
      <form onSubmit={add} className="tech-card tech-assign">
        <h4>
          <Wrench size={16} /> Gán thiết bị cho {tech.name || tech.email}
        </h4>
        <label className="tech-field">
          <span>
            Mã thiết bị <b className="tech-req">*</b>
          </span>
          <textarea
            className="tech-input"
            rows={2}
            placeholder="GTIControl1380-1396, HybridControl0016"
            value={ids}
            onChange={(e) => setIds(e.target.value)}
          />
          <small className="tech-muted">
            Cách nhau bằng dấu phẩy / xuống dòng; dải mã: GTIControl1380-1396.
          </small>
        </label>
        <div className="tech-assign-row">
          <label className="tech-field">
            <span>Chủ máy (userId hoặc email)</span>
            <input
              className="tech-input"
              placeholder="Để trống = mọi tài khoản có mã này"
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              title="Nhập khi mã thiết bị bị trùng: kỹ thuật viên chỉ thấy máy của đúng tài khoản này"
            />
          </label>
          <label className="tech-field">
            <span>Ghi chú (số hoá đơn, lô hàng)</span>
            <input
              className="tech-input"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary tech-nowrap"
            disabled={busy || !ids.trim()}
          >
            <Plus size={16} /> {busy ? 'Đang gán...' : 'Gán thiết bị'}
          </button>
        </div>
        {msg && (
          <p
            className={`tech-alert ${msg.ok ? 'tech-alert-ok' : 'tech-alert-err'}`}
          >
            {msg.text}
          </p>
        )}
      </form>

      <div className="tech-card">
        <div className="tech-toolbar">
          <h4>
            Thiết bị phụ trách{' '}
            <span className="tech-muted">({items?.length ?? 0})</span>
          </h4>
          {(items?.length ?? 0) > 5 && (
            <div className="tech-search">
              <Search size={16} />
              <input
                className="tech-input"
                placeholder="Tìm mã, email chủ máy…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
          )}
        </div>
        {!items ? (
          <div className="loading">Đang tải...</div>
        ) : shown.length === 0 ? (
          <div className="tech-empty">
            {items.length ? 'Không có máy nào khớp.' : 'Chưa gán thiết bị nào.'}
          </div>
        ) : (
          <div className="tech-table-wrap">
            <table className="tech-table tech-table-sm">
              <thead>
                <tr>
                  <th>Thiết bị</th>
                  <th>Chủ máy</th>
                  <th>Ghi chú</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((d) => (
                  <tr key={`${d.assignmentId}-${d.ownerUid ?? ''}`}>
                    <td>
                      <span className="tech-mono">{d.deviceId}</span>
                      {d.kind && (
                        <span className={`tech-kind tech-kind-${d.kind}`}>
                          {KIND[d.kind]}
                        </span>
                      )}
                    </td>
                    <td>
                      {d.ownerUid ? (
                        <>
                          {d.ownerEmail ?? (
                            <span className="tech-mono">{d.ownerUid}</span>
                          )}
                          {d.assignedOwnerUid && (
                            <span
                              className="tech-tag"
                              title={`Chỉ máy của userId ${d.assignedOwnerUid}`}
                            >
                              chỉ chủ này
                            </span>
                          )}
                        </>
                      ) : d.assignedOwnerUid ? (
                        <span className="tech-muted">
                          Chủ này chưa thêm máy:{' '}
                          {d.ownerEmail ?? (
                            <span className="tech-mono">
                              {d.assignedOwnerUid}
                            </span>
                          )}
                        </span>
                      ) : (
                        <span className="tech-muted">
                          Chưa lắp / chưa thêm vào app
                        </span>
                      )}
                    </td>
                    <td>
                      {d.note === SELF_ADDED ? (
                        <span className="tech-tag tech-tag-self">
                          KTV tự thêm
                        </span>
                      ) : (
                        d.note || <span className="tech-muted">—</span>
                      )}
                    </td>
                    <td className="tech-right">
                      <button
                        className="btn-icon danger"
                        title="Bỏ gán"
                        onClick={() => void remove(d)}
                      >
                        <Trash2 size={16} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default Technicians;
