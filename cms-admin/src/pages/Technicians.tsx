import React, { useEffect, useState } from 'react';
import { Eye, Plus, Trash2, UserCheck, Wrench, X } from 'lucide-react';
import {
  addTechnicianDevices,
  createTechnician,
  deleteTechnician,
  getTechnicianDevices,
  getTechnicians,
  removeTechnicianDevice,
  updateTechnician,
} from '../services/api';
import type { CmsTechnician, CmsTechnicianDevice, TechnicianLevel } from '../services/api';

const LEVEL: Record<TechnicianLevel, string> = { view: 'Chỉ xem', control: 'Xem + cài đặt' };
const KIND: Record<string, string> = { inverter: 'Hòa lưới', charger: 'Bộ sạc', hybrid: 'Hybrid' };

const errText = (e: unknown, fallback: string) => {
  const m = (e as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof m === 'string' ? m : Array.isArray(m) ? m.join(', ') : fallback;
};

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

  const replace = (t: CmsTechnician) => setRows((rs) => rs.map((r) => (r.id === t.id ? t : r)));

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
      setForm({ email: '', name: '', phone: '', maxDevices: '500', level: 'control', note: '' });
      setShowForm(false);
      setOpen(t.id);
    } catch (err) {
      setFormError(errText(err, 'Không tạo được'));
    } finally {
      setBusy(false);
    }
  };

  const patch = async (t: CmsTechnician, body: Parameters<typeof updateTechnician>[1]) => {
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

  return (
    <div className="page">
      <div className="page-header-actions">
        <div>
          <h1>Kỹ thuật viên</h1>
          <p>
            Người bán / thợ lắp đặt được theo dõi và bảo hành các thiết bị đã bán. Gán thiết bị theo mã ở đây, khách
            không cần đồng ý. Thiết bị chưa lắp vẫn gán được, tự hiện khi khách thêm vào app.
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setShowForm(!showForm)}>
          <Plus size={16} /> Thêm kỹ thuật viên
        </button>
      </div>

      {showForm && (
        <div className="form-card">
          <div className="form-card-header">
            <h3>Cấp vai trò kỹ thuật viên</h3>
            <button className="btn-icon" onClick={() => setShowForm(false)}>
              <X size={20} />
            </button>
          </div>
          <form onSubmit={create} className="blacklist-form">
            <div className="form-group">
              <label>
                Email tài khoản app <span className="required">*</span>
              </label>
              <input
                type="email"
                placeholder="dai.ly@gmail.com"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>Tên hiển thị cho khách</label>
              <input
                type="text"
                placeholder="Đại lý Minh Phát"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>SĐT bảo hành (khách thấy)</label>
              <input type="text" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </div>
            <div className="form-group">
              <label>Hạn mức (số máy)</label>
              <input
                type="number"
                min={1}
                value={form.maxDevices}
                onChange={(e) => setForm({ ...form, maxDevices: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>Quyền</label>
              <select
                value={form.level}
                onChange={(e) => setForm({ ...form, level: e.target.value as TechnicianLevel })}
              >
                <option value="control">{LEVEL.control}</option>
                <option value="view">{LEVEL.view}</option>
              </select>
            </div>
            <div className="form-group">
              <label>Ghi chú</label>
              <input type="text" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
            </div>
            {formError && <p className="form-error">{formError}</p>}
            <div className="form-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowForm(false)}>
                Huỷ
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy || !form.email.trim()}>
                <UserCheck size={16} /> {busy ? 'Đang lưu...' : 'Cấp vai trò'}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="table-container">
        {loading ? (
          <div className="loading">Đang tải...</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Kỹ thuật viên</th>
                <th>SĐT</th>
                <th>Máy / hạn mức</th>
                <th>Quyền</th>
                <th>Trạng thái</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <React.Fragment key={t.id}>
                  <tr className={open === t.id ? 'selected' : ''}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{t.name || t.email}</div>
                      {t.name && <div className="text-muted">{t.email}</div>}
                      {t.note && <div className="text-muted">{t.note}</div>}
                    </td>
                    <td>
                      <input
                        type="text"
                        defaultValue={t.phone ?? ''}
                        style={{ width: 120 }}
                        onBlur={(e) => {
                          if (e.target.value.trim() !== (t.phone ?? '')) void patch(t, { phone: e.target.value });
                        }}
                      />
                    </td>
                    <td>
                      {t.used} /{' '}
                      <input
                        type="number"
                        min={1}
                        defaultValue={t.maxDevices}
                        style={{ width: 80 }}
                        onBlur={(e) => {
                          const n = Number(e.target.value);
                          if (n !== t.maxDevices) void patch(t, { maxDevices: n });
                        }}
                      />
                    </td>
                    <td>
                      <select
                        value={t.level}
                        onChange={(e) => void patch(t, { level: e.target.value as TechnicianLevel })}
                      >
                        <option value="control">{LEVEL.control}</option>
                        <option value="view">{LEVEL.view}</option>
                      </select>
                    </td>
                    <td>
                      <button
                        className={`status-badge ${t.active ? 'active' : 'inactive'}`}
                        style={{ cursor: 'pointer', border: 0 }}
                        title={t.active ? 'Bấm để tạm khoá' : 'Bấm để mở lại'}
                        onClick={() => void patch(t, { active: !t.active })}
                      >
                        {t.active ? 'Đang hoạt động' : 'Tạm khoá'}
                      </button>
                    </td>
                    <td className="actions">
                      <button
                        className="btn-icon"
                        title="Thiết bị phụ trách"
                        onClick={() => setOpen(open === t.id ? null : t.id)}
                      >
                        <Eye size={16} />
                      </button>
                      {confirmDelete === t.id ? (
                        <>
                          <button className="btn-icon danger" onClick={() => void remove(t)}>
                            <span style={{ fontSize: 12 }}>Gỡ hẳn</span>
                          </button>
                          <button className="btn-icon" onClick={() => setConfirmDelete(null)}>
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
                    </td>
                  </tr>
                  {open === t.id && (
                    <tr>
                      <td colSpan={6}>
                        <TechnicianDevices tech={t} onChanged={() => void load()} />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="empty-state">
                    Chưa có kỹ thuật viên nào
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

/** Devices of one technician: assign by id / range, remove one. */
const TechnicianDevices: React.FC<{ tech: CmsTechnician; onChanged: () => void }> = ({ tech, onChanged }) => {
  const [items, setItems] = useState<CmsTechnicianDevice[] | null>(null);
  const [ids, setIds] = useState('');
  const [note, setNote] = useState('');
  const [owner, setOwner] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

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
      if (r.ownerChanged) parts.push(`${r.ownerChanged} đã có, đổi sang chủ máy này`);
      if (r.existing) parts.push(`${r.existing} đã có từ trước`);
      if (r.notInstalledYet.length) parts.push(`${r.notInstalledYet.length} chưa lắp (sẽ tự hiện khi khách thêm)`);
      if (r.notOwnedBy.length)
        parts.push(`chủ này chưa có: ${r.notOwnedBy.join(', ')} (sẽ tự hiện khi chủ này thêm)`);
      if (r.sharedIds.length)
        parts.push(
          `CHÚ Ý: ${r.sharedIds.join(', ')} đang có ở nhiều tài khoản, kỹ thuật viên thấy hết. Gán lại kèm userId chủ máy để chỉ thấy đúng máy`
        );
      if (r.invalid.length) parts.push(`bỏ qua mã sai: ${r.invalid.join(', ')}`);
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

  return (
    <div style={{ padding: '8px 0' }}>
      <form onSubmit={add} className="blacklist-form" style={{ marginBottom: 12 }}>
        <div className="form-group" style={{ flex: 2 }}>
          <label>Mã thiết bị đã bán</label>
          <textarea
            rows={2}
            placeholder="GTIControl1380-1396, HybridControl0016"
            value={ids}
            onChange={(e) => setIds(e.target.value)}
            style={{ width: '100%' }}
          />
        </div>
        <div className="form-group">
          <label>Chủ máy (userId hoặc email, không bắt buộc)</label>
          <input
            type="text"
            placeholder="Để trống = mọi tài khoản có mã này"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            title="Nhập khi mã thiết bị bị trùng: kỹ thuật viên chỉ thấy máy của đúng tài khoản này"
          />
        </div>
        <div className="form-group">
          <label>Ghi chú (số hoá đơn, lô hàng)</label>
          <input type="text" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !ids.trim()}>
            <Wrench size={16} /> {busy ? 'Đang gán...' : 'Gán thiết bị'}
          </button>
        </div>
        {msg && <p className={msg.ok ? 'text-muted' : 'form-error'}>{msg.text}</p>}
      </form>

      {!items ? (
        <div className="loading">Đang tải...</div>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Thiết bị</th>
              <th>Chủ máy</th>
              <th>Ghi chú</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr key={`${d.assignmentId}-${d.ownerUid ?? ''}`}>
                <td>
                  <span className="monospace">{d.deviceId}</span>{' '}
                  {d.kind && <span className="text-muted">{KIND[d.kind]}</span>}
                </td>
                <td>
                  {d.ownerUid ? (
                    (d.ownerEmail ?? <span className="monospace">{d.ownerUid}</span>)
                  ) : d.assignedOwnerUid ? (
                    <span className="text-muted">
                      Chủ này chưa thêm máy:{' '}
                      {d.ownerEmail ?? <span className="monospace">{d.assignedOwnerUid}</span>}
                    </span>
                  ) : (
                    <span className="text-muted">Chưa lắp / chưa thêm vào app</span>
                  )}
                  {d.assignedOwnerUid && d.ownerUid && (
                    <span className="text-muted" title={`Chỉ máy của userId ${d.assignedOwnerUid}`}>
                      {' '}
                      · chỉ chủ này
                    </span>
                  )}
                </td>
                <td>{d.note || <span className="text-muted">—</span>}</td>
                <td className="actions">
                  <button className="btn-icon danger" title="Bỏ gán" onClick={() => void remove(d)}>
                    <Trash2 size={16} />
                  </button>
                </td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr>
                <td colSpan={4} className="empty-state">
                  Chưa gán thiết bị nào
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
};

export default Technicians;
