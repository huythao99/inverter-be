import React, { useEffect, useState } from 'react';
import {
  activateEspFirmware,
  deleteEspFirmware,
  getEspFirmwareConfig,
  getEspFirmwares,
  updateEspFirmwareNotes,
  uploadEspFirmware,
} from '../services/api';
import type {
  EspChannel,
  EspFirmware as EspFirmwareItem,
  EspFirmwareConfig,
  EspProduct,
} from '../services/api';
import {
  BatteryCharging,
  Check,
  Cpu,
  FileText,
  Loader2,
  Plus,
  Shuffle,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { FirmwareTabs } from '../components/SectionNav';
import { useSearchParams } from 'react-router-dom';
import Segmented from '../components/Segmented';

const emptyForm = {
  version: '',
  notes: '',
  releaseNotes: '',
  activate: '' as '' | EspChannel,
};

const RELEASE_NOTES_HINT =
  'Shown to users in the app / web (Vietnamese, one change per line), e.g.\n' +
  'Sửa lỗi máy không xả sau khi cập nhật\nKết nối WiFi ổn định hơn';

const PRODUCTS: { key: EspProduct; label: string; defaultFile: string }[] = [
  { key: 'inverter', label: 'Inverter (hoà lưới)', defaultFile: 'firmware.bin / firmware-beta.bin' },
  { key: 'charger', label: 'Charger (bộ sạc)', defaultFile: 'firmware-charger.bin' },
  { key: 'hybrid', label: 'Hybrid', defaultFile: '— (no firmware yet)' },
];
const productLabel = (p: EspProduct) => PRODUCTS.find((x) => x.key === p)?.label ?? p;

const errorText = (err: unknown, fallback: string) => {
  const message = (err as { response?: { data?: { message?: string | string[] } } })?.response
    ?.data?.message;
  return Array.isArray(message) ? message.join(', ') : message || fallback;
};

/**
 * ESP32 firmware builds per product (inverter / charger / hybrid). Uploading
 * stores firmware.bin on DO Spaces ({baseUrl}/{product}/{version}/
 * firmware.bin); "Set stable" / "Set beta" picks which build devices of that
 * product download (beta-list devices get the beta build). Until a build is
 * active on a channel, the old fixed file of the product is used.
 */
const EspFirmware: React.FC = () => {
  const [items, setItems] = useState<EspFirmwareItem[]>([]);
  const [config, setConfig] = useState<EspFirmwareConfig | null>(null);
  const [params, setParams] = useSearchParams();
  const qp = params.get('product');
  const product: EspProduct = qp === 'charger' ? 'charger' : qp?.startsWith('hybrid') ? 'hybrid' : 'inverter';
  const setProduct = (p: EspProduct) =>
    setParams(
      (prev) => {
        const n = new URLSearchParams(prev);
        n.set('product', p);
        return n;
      },
      { replace: true },
    );
  const [isLoading, setIsLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [binFile, setBinFile] = useState<File | null>(null);
  const [formError, setFormError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  // Notes / release notes editor (one build at a time).
  const [editing, setEditing] = useState<EspFirmwareItem | null>(null);
  const [editNotes, setEditNotes] = useState({ notes: '', releaseNotes: '' });
  const [editError, setEditError] = useState('');
  const [isSavingNotes, setIsSavingNotes] = useState(false);

  const openNotes = (it: EspFirmwareItem) => {
    setEditing(it);
    setEditNotes({ notes: it.notes ?? '', releaseNotes: it.releaseNotes ?? '' });
    setEditError('');
  };

  const saveNotes = async () => {
    if (!editing) return;
    setIsSavingNotes(true);
    setEditError('');
    try {
      await updateEspFirmwareNotes(editing._id, {
        notes: editNotes.notes,
        releaseNotes: editNotes.releaseNotes,
      });
      setNotice(`Saved notes of v${editing.version}`);
      setEditing(null);
      fetchAll();
    } catch (err) {
      setEditError(errorText(err, 'Could not save'));
    } finally {
      setIsSavingNotes(false);
    }
  };

  const fetchAll = async () => {
    setIsLoading(true);
    try {
      const [list, cfg] = await Promise.all([
        getEspFirmwares(product),
        getEspFirmwareConfig(),
      ]);
      setItems(list.data);
      setConfig(cfg.data);
    } catch (err) {
      console.error('Failed to fetch ESP32 firmwares', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product]);

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!binFile) {
      setFormError('Choose firmware.bin');
      return;
    }
    if (!/^\d+\.\d+\.\d+$/.test(form.version.trim())) {
      setFormError('Version must look like 1.0.15 (= currentFirmwareVersion of the build)');
      return;
    }
    const maxBytes = config ? config.maxBytesByProduct?.[product] ?? config.maxBytes : 0;
    if (config && binFile.size > maxBytes) {
      setFormError(`File is larger than the ${product} OTA partition (${maxBytes} B)`);
      return;
    }
    if (
      form.activate === 'stable' &&
      !window.confirm(
        `Make ${productLabel(product)} v${form.version.trim()} the STABLE firmware right after the upload?\n\nEvery ${product} device will be offered it.`,
      )
    ) {
      return;
    }
    setIsSubmitting(true);
    setFormError('');
    setNotice('');
    setUploadPct(0);
    try {
      const res = await uploadEspFirmware(
        {
          product,
          version: form.version.trim(),
          notes: form.notes.trim() || undefined,
          releaseNotes: form.releaseNotes.trim() || undefined,
          activate: form.activate || undefined,
          bin: binFile,
        },
        setUploadPct,
      );
      setNotice(
        res.data.warning
          ? `Uploaded v${res.data.version}. Warning: ${res.data.warning}`
          : `Uploaded v${res.data.version}${form.activate ? ` and set as ${form.activate}` : ''}`,
      );
      setForm(emptyForm);
      setBinFile(null);
      setShowForm(false);
      fetchAll();
    } catch (err) {
      setFormError(errorText(err, 'Upload failed'));
    } finally {
      setIsSubmitting(false);
      setUploadPct(null);
    }
  };

  const handleActivate = async (it: EspFirmwareItem, channel: EspChannel) => {
    const current = config?.active?.[it.product ?? 'inverter']?.[channel].version;
    if (
      !window.confirm(
        `Set ${productLabel(it.product ?? 'inverter')} v${it.version} as ${channel.toUpperCase()}?\n\nCurrently ${channel}: v${current ?? '?'}.` +
          (channel === 'stable'
            ? `\nAll ${it.product ?? 'inverter'} devices (except the beta list) will be offered this build.`
            : `\n${it.product ?? 'inverter'} devices on the beta list will be offered this build.`),
      )
    ) {
      return;
    }
    setBusyId(it._id);
    try {
      await activateEspFirmware(it._id, channel);
      setNotice(`v${it.version} is now ${channel}`);
      fetchAll();
    } catch (err) {
      alert(errorText(err, 'Failed to activate'));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteEspFirmware(id);
      setDeleteConfirm(null);
      fetchAll();
    } catch (err) {
      alert(errorText(err, 'Failed to delete'));
    }
  };

  const activeCard = (channel: EspChannel) => {
    const a = config?.active?.[product]?.[channel];
    return (
      <div className="esp-active-card">
        <span className="muted">{channel === 'stable' ? 'Stable (all devices)' : 'Beta (beta list)'}</span>
        <strong>{a ? `v${a.version}` : '—'}</strong>
        <span className="muted">
          {a?.source === 'default'
            ? `fixed file: ${PRODUCTS.find((x) => x.key === product)?.defaultFile}`
            : 'uploaded build'}
        </span>
      </div>
    );
  };

  return (
    <div className="page esp-firmware-page">
      <FirmwareTabs />
      <div className="page-header-actions">
        <div>
          <h1>ESP32</h1>
          <p>
            ESP32 firmware builds per device type. Upload{' '}
            <code>.pio/build/esp32dev/firmware.bin</code>, then set it as beta to test on the
            beta list and as stable to release it. Each device downloads the build active for
            its type and channel.
          </p>
        </div>
        <button
          className="btn btn-primary"
          onClick={() => setShowForm(!showForm)}
          disabled={config ? !config.uploadEnabled : false}
          title={config && !config.uploadEnabled ? 'Upload is not configured on the server' : ''}
        >
          <Plus size={16} />
          Upload firmware
        </button>
      </div>

      {config && !config.uploadEnabled && (
        <p className="notice notice-warn">
          Upload is disabled: set DO_SPACES_KEY / DO_SPACES_SECRET in the backend .env.
        </p>
      )}

      <div className="product-switch">
        <Segmented<EspProduct>
          ariaLabel="Loại thiết bị"
          value={product}
          onChange={(p) => {
            setProduct(p);
            setDeleteConfirm(null);
          }}
          options={[
            { value: 'inverter', label: 'Inverter', icon: Cpu },
            { value: 'charger', label: 'Charger', icon: BatteryCharging },
            { value: 'hybrid', label: 'Hybrid', icon: Shuffle },
          ]}
        />
      </div>

      <div className="esp-active-row">
        {activeCard('stable')}
        {activeCard('beta')}
      </div>

      {showForm && (
        <div className="form-card">
          <div className="form-card-header">
            <h3>Upload ESP32 firmware — {productLabel(product)}</h3>
            <button className="btn-icon" onClick={() => setShowForm(false)}>
              <X size={18} />
            </button>
          </div>
          <form onSubmit={handleUpload} className="blacklist-form">
            <div className="form-row">
              <div className="form-group">
                <label>Device type</label>
                <select
                  value={product}
                  onChange={(e) => setProduct(e.target.value as EspProduct)}
                >
                  {PRODUCTS.map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label>
                  firmware.bin <span className="required">*</span>
                </label>
                <input
                  type="file"
                  accept=".bin,application/octet-stream"
                  onChange={(e) => setBinFile(e.target.files?.[0] ?? null)}
                />
              </div>
              <div className="form-group">
                <label>
                  Version <span className="required">*</span>
                </label>
                <input
                  type="text"
                  placeholder="1.0.15"
                  value={form.version}
                  onChange={(e) => setForm({ ...form, version: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label>After upload</label>
                <select
                  value={form.activate}
                  onChange={(e) =>
                    setForm({ ...form, activate: e.target.value as '' | EspChannel })
                  }
                >
                  <option value="">Just upload</option>
                  <option value="beta">Set as beta</option>
                  <option value="stable">Set as stable</option>
                </select>
              </div>
            </div>
            <div className="form-group">
              <label>
                Notes <span className="optional">(optional)</span>
              </label>
              <input
                type="text"
                value={form.notes}
                placeholder="Internal, CMS only"
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>
                Release notes for users <span className="optional">(optional)</span>
              </label>
              <textarea
                rows={4}
                maxLength={3000}
                value={form.releaseNotes}
                placeholder={RELEASE_NOTES_HINT}
                onChange={(e) => setForm({ ...form, releaseNotes: e.target.value })}
              />
            </div>
            <p className="muted">
              Version must equal <code>currentFirmwareVersion</code> of the build (the backend
              checks the file contains it). Stored at{' '}
              <code>
                {config?.baseUrl ?? '…/firmware/esp32'}/{product}/
                {form.version.trim() || '<version>'}/firmware.bin
              </code>
              ; an existing version is never overwritten.
            </p>
            {uploadPct !== null && (
              <div className="upload-progress">
                <div className="upload-progress-bar" style={{ width: `${uploadPct}%` }} />
                <span>{uploadPct < 100 ? `Uploading ${uploadPct}%` : 'Checking & storing…'}</span>
              </div>
            )}
            {formError && <p className="form-error">{formError}</p>}
            <div className="form-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowForm(false)}
                disabled={isSubmitting}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
                {isSubmitting ? <Loader2 size={16} className="spin" /> : <Upload size={16} />}
                {isSubmitting ? 'Uploading...' : 'Upload'}
              </button>
            </div>
          </form>
        </div>
      )}

      {notice && (
        <p className={`notice ${notice.includes('Warning') ? 'notice-warn' : ''}`}>
          {notice}
          <button className="btn-icon" onClick={() => setNotice('')}>
            <X size={14} />
          </button>
        </p>
      )}

      <div className="table-container">
        {isLoading ? (
          <div className="loading">Loading ESP32 firmware...</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Version</th>
                <th>Channel</th>
                <th>Size</th>
                <th>SHA-256</th>
                <th>Uploaded</th>
                <th>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it) => (
                <tr key={it._id}>
                  <td>
                    <a href={it.url} target="_blank" rel="noreferrer">
                      {it.version}
                    </a>
                    {it.notes && <div className="muted">{it.notes}</div>}
                    {it.releaseNotes ? (
                      <div
                        className="muted"
                        style={{ whiteSpace: 'pre-line' }}
                        title="Release notes (users)"
                      >
                        📝 {it.releaseNotes}
                      </div>
                    ) : (
                      <div className="muted" style={{ fontStyle: 'italic' }}>
                        No release notes
                      </div>
                    )}
                  </td>
                  <td>
                    {it.channels.length ? (
                      it.channels.map((c) => (
                        <span
                          key={c}
                          className={`status-badge ${c === 'stable' ? 'active' : ''}`}
                        >
                          {c}
                        </span>
                      ))
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>{(it.size / 1024).toFixed(0)} KB</td>
                  <td className="monospace" title={it.sha256}>
                    {it.sha256.slice(0, 12)}…
                  </td>
                  <td className="muted">{new Date(it.createdAt).toLocaleString()}</td>
                  <td className="actions">
                    {busyId === it._id ? (
                      <Loader2 size={16} className="spin" />
                    ) : (
                      <>
                        <button
                          className="btn-icon"
                          onClick={() => openNotes(it)}
                          title="Edit notes / release notes"
                        >
                          <FileText size={16} />
                        </button>
                        {!it.channels.includes('beta') && (
                          <button
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleActivate(it, 'beta')}
                          >
                            Set beta
                          </button>
                        )}
                        {!it.channels.includes('stable') && (
                          <button
                            className="btn btn-primary btn-sm"
                            onClick={() => handleActivate(it, 'stable')}
                          >
                            Set stable
                          </button>
                        )}
                        {it.channels.length === 0 &&
                          (deleteConfirm === it._id ? (
                            <>
                              <button
                                className="btn-icon danger"
                                onClick={() => handleDelete(it._id)}
                                title="Confirm delete"
                              >
                                <Check size={16} />
                              </button>
                              <button className="btn-icon" onClick={() => setDeleteConfirm(null)}>
                                <X size={16} />
                              </button>
                            </>
                          ) : (
                            <button
                              className="btn-icon danger"
                              onClick={() => setDeleteConfirm(it._id)}
                              title="Delete (the file is removed from Spaces too)"
                            >
                              <Trash2 size={16} />
                            </button>
                          ))}
                      </>
                    )}
                  </td>
                </tr>
              ))}
              {items.length === 0 && (
                <tr>
                  <td colSpan={6} className="empty-state">
                    No {product} build uploaded yet — devices use the fixed file (
                    {PRODUCTS.find((x) => x.key === product)?.defaultFile})
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {editing && (
        <div className="modal-backdrop" onClick={() => !isSavingNotes && setEditing(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>
              {productLabel(editing.product)} v{editing.version}
            </h3>
            <div className="form-group">
              <label>Internal note (CMS only)</label>
              <input
                type="text"
                maxLength={500}
                value={editNotes.notes}
                onChange={(e) => setEditNotes({ ...editNotes, notes: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label>Release notes for users (app / web)</label>
              <textarea
                rows={8}
                maxLength={3000}
                value={editNotes.releaseNotes}
                placeholder={RELEASE_NOTES_HINT}
                onChange={(e) => setEditNotes({ ...editNotes, releaseNotes: e.target.value })}
              />
              <p className="muted">
                Users see it before updating to this version and in the version history. Empty =
                not shown.
              </p>
            </div>
            {editError && <p className="form-error">{editError}</p>}
            <div className="modal-actions">
              <button
                className="btn btn-secondary"
                onClick={() => setEditing(null)}
                disabled={isSavingNotes}
              >
                Cancel
              </button>
              <button className="btn btn-primary" onClick={saveNotes} disabled={isSavingNotes}>
                {isSavingNotes ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
                Save
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default EspFirmware;
