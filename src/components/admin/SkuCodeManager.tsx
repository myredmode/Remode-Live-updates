import React, { useState, useMemo, useEffect } from 'react';
import { Plus, Trash2, Save, RotateCcw, CheckCircle2, AlertCircle } from 'lucide-react';
import type { SkuCodeMappings, StoreSettings } from '../../types';
import {
  DEFAULT_SKU_CODE_MAPPINGS,
  getEffectiveSkuMappings,
  sanitizeSkuCodeToken,
  generateStructuredVariantSku,
} from '../../utils/skuGenerator';
import { getAdminAuthHeaders as buildAdminAuthHeaders } from '../../utils/authSession';

interface SkuCodeManagerProps {
  settings: StoreSettings;
  updateSettings: (newSettings: StoreSettings) => void;
  onStatus?: (msg: string, type?: 'success' | 'error') => void;
}

type ManagerSubTab = 'categories' | 'designs' | 'colors' | 'sizes';

export const SkuCodeManager: React.FC<SkuCodeManagerProps> = ({
  settings,
  updateSettings,
  onStatus,
}) => {
  const [subTab, setSubTab] = useState<ManagerSubTab>('categories');
  const [mappings, setMappings] = useState<SkuCodeMappings>(() =>
    getEffectiveSkuMappings(settings?.skuCodeMappings)
  );
  const [selectedCatCode, setSelectedCatCode] = useState<string>('TRS');
  const [isSaving, setIsSaving] = useState(false);

  // Add row inputs
  const [newCatName, setNewCatName] = useState('');
  const [newCatCode, setNewCatCode] = useState('');
  const [newDesignName, setNewDesignName] = useState('');
  const [newDesignCode, setNewDesignCode] = useState('');
  const [newColorName, setNewColorName] = useState('');
  const [newColorCode, setNewColorCode] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [localSuccess, setLocalSuccess] = useState<string | null>(null);

  // Live preview tester
  const [previewCat, setPreviewCat] = useState('Trouser');
  const [previewDesign, setPreviewDesign] = useState('Straight Fit');
  const [previewColor, setPreviewColor] = useState('Black');
  const [previewSize, setPreviewSize] = useState('38');

  useEffect(() => {
    setMappings(getEffectiveSkuMappings(settings?.skuCodeMappings));
  }, [settings?.skuCodeMappings]);

  const uniqueCategoryCodes = useMemo(() => {
    const map = new Map<string, string[]>();
    (Object.entries(mappings.categoryCodes) as Array<[string, string]>).forEach(([name, code]) => {
      if (!map.has(code)) map.set(code, []);
      map.get(code)!.push(name);
    });
    Object.keys(mappings.designCodesByCategory).forEach((code) => {
      if (!map.has(code)) map.set(code, []);
    });
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [mappings.categoryCodes, mappings.designCodesByCategory]);

  const previewResult = useMemo(
    () =>
      generateStructuredVariantSku({
        category: previewCat,
        design: previewDesign,
        colorName: previewColor,
        size: previewSize,
        mappings,
      }),
    [previewCat, previewDesign, previewColor, previewSize, mappings]
  );

  const notify = (msg: string, type: 'success' | 'error' = 'success') => {
    if (type === 'error') {
      setLocalError(msg);
      setLocalSuccess(null);
    } else {
      setLocalSuccess(msg);
      setLocalError(null);
    }
    onStatus?.(msg, type);
  };

  const handleAddCategory = () => {
    const name = newCatName.trim().toLowerCase();
    const code = sanitizeSkuCodeToken(newCatCode, 5);
    if (!name || code.length < 2) {
      notify('Enter a category name and a 2–5 character alphanumeric code.', 'error');
      return;
    }
    setMappings((prev) => ({
      ...prev,
      categoryCodes: { ...prev.categoryCodes, [name]: code },
      designCodesByCategory: prev.designCodesByCategory[code]
        ? prev.designCodesByCategory
        : { ...prev.designCodesByCategory, [code]: {} },
    }));
    setNewCatName('');
    setNewCatCode('');
    setLocalError(null);
  };

  const handleRemoveCategory = (name: string) => {
    setMappings((prev) => {
      const next = { ...prev.categoryCodes };
      delete next[name];
      return { ...prev, categoryCodes: next };
    });
  };

  const handleAddDesign = () => {
    const name = newDesignName.trim().toLowerCase();
    const code = sanitizeSkuCodeToken(newDesignCode, 5);
    if (!name || code.length < 2) {
      notify('Enter a design/fit name and a 2–5 character alphanumeric code.', 'error');
      return;
    }
    setMappings((prev) => ({
      ...prev,
      designCodesByCategory: {
        ...prev.designCodesByCategory,
        [selectedCatCode]: {
          ...(prev.designCodesByCategory[selectedCatCode] || {}),
          [name]: code,
        },
      },
    }));
    setNewDesignName('');
    setNewDesignCode('');
    setLocalError(null);
  };

  const handleRemoveDesign = (catCode: string, designName: string) => {
    setMappings((prev) => {
      const nextCatMap = { ...(prev.designCodesByCategory[catCode] || {}) };
      delete nextCatMap[designName];
      return {
        ...prev,
        designCodesByCategory: {
          ...prev.designCodesByCategory,
          [catCode]: nextCatMap,
        },
      };
    });
  };

  const handleAddColor = () => {
    const name = newColorName.trim().toLowerCase();
    const code = sanitizeSkuCodeToken(newColorCode, 5);
    if (!name || code.length < 2) {
      notify('Enter a colour name and a 2–5 character alphanumeric code.', 'error');
      return;
    }
    setMappings((prev) => ({
      ...prev,
      colorCodes: { ...prev.colorCodes, [name]: code },
    }));
    setNewColorName('');
    setNewColorCode('');
    setLocalError(null);
  };

  const handleRemoveColor = (name: string) => {
    setMappings((prev) => {
      const next = { ...prev.colorCodes };
      delete next[name];
      return { ...prev, colorCodes: next };
    });
  };

  const handleSave = async () => {
    setIsSaving(true);
    setLocalError(null);
    setLocalSuccess(null);
    try {
      const res = await fetch('/api/admin/sku-mappings', {
        method: 'PUT',
        headers: buildAdminAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ skuCodeMappings: mappings }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        throw new Error(data?.message || `Failed to save SKU code mappings (${res.status}).`);
      }
      const savedMappings = getEffectiveSkuMappings(data?.skuCodeMappings || mappings);
      setMappings(savedMappings);
      updateSettings({
        ...settings,
        skuCodeMappings: savedMappings,
      });
      notify('SKU code mappings saved. New products and new variants will use these controlled codes.');
    } catch (err: any) {
      notify(err?.message || 'Failed to save SKU code mappings.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const handleResetDefaults = () => {
    setMappings(getEffectiveSkuMappings(DEFAULT_SKU_CODE_MAPPINGS));
    notify('Restored default SKU code mappings. Click Save Mappings to persist.');
  };

  return (
    <div className="bg-white border border-[#E5E5E5] rounded-xl p-6 sm:p-8 space-y-6">
      <div className="border-b border-[#E5E5E5] pb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-semibold text-[#222222]">
            SKU Code Management
          </h3>
          <p className="text-xs text-[#777777] mt-1">
            Controlled codes for automatic warehouse SKU generation in format{' '}
            <span className="font-mono font-semibold text-[#222222]">
              CATEGORY-DESIGN-COLOUR-SIZE
            </span>
            . Existing saved products and placed orders are never modified when mappings change.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleResetDefaults}
            className="h-9 px-3 rounded-lg border border-[#E5E5E5] text-xs font-medium text-[#222222] hover:bg-[#F7F6F3] flex items-center gap-1.5 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset Defaults</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving}
            className="h-9 px-4 rounded-lg bg-[#222222] hover:bg-black text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isSaving ? 'Saving...' : 'Save Mappings'}</span>
          </button>
        </div>
      </div>

      {localError && (
        <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{localError}</span>
        </div>
      )}
      {localSuccess && (
        <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{localSuccess}</span>
        </div>
      )}

      {/* Live Preview Tester */}
      <div className="p-4 rounded-lg bg-[#F7F6F3] border border-[#E5E5E5] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#777777]">
            Live SKU Preview
          </span>
          <span className="font-mono text-sm font-bold text-[#222222] bg-white px-3 py-1 border border-[#E5E5E5] rounded">
            {previewResult.sku}
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
          <input
            type="text"
            value={previewCat}
            onChange={(e) => setPreviewCat(e.target.value)}
            placeholder="Category"
            className="h-8 px-2.5 bg-white border border-[#E5E5E5] rounded text-[#222222] outline-none focus:border-[#222222]"
          />
          <input
            type="text"
            value={previewDesign}
            onChange={(e) => setPreviewDesign(e.target.value)}
            placeholder="Design / Fit"
            className="h-8 px-2.5 bg-white border border-[#E5E5E5] rounded text-[#222222] outline-none focus:border-[#222222]"
          />
          <input
            type="text"
            value={previewColor}
            onChange={(e) => setPreviewColor(e.target.value)}
            placeholder="Colour"
            className="h-8 px-2.5 bg-white border border-[#E5E5E5] rounded text-[#222222] outline-none focus:border-[#222222]"
          />
          <input
            type="text"
            value={previewSize}
            onChange={(e) => setPreviewSize(e.target.value)}
            placeholder="Size (e.g. 38 or M)"
            className="h-8 px-2.5 bg-white border border-[#E5E5E5] rounded text-[#222222] outline-none focus:border-[#222222]"
          />
        </div>
        {previewResult.unmappedParts.length > 0 && (
          <p className="text-[11px] text-amber-700">
            Unmapped segment(s): {previewResult.unmappedParts.join(', ')}. Add a controlled code below.
          </p>
        )}
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex items-center gap-6 border-b border-[#E5E5E5] overflow-x-auto">
        {(
          [
            { key: 'categories', label: 'CATEGORY CODES' },
            { key: 'designs', label: 'DESIGN CODES' },
            { key: 'colors', label: 'COLOUR CODES' },
            { key: 'sizes', label: 'SIZE CODES' },
          ] as Array<{ key: ManagerSubTab; label: string }>
        ).map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setSubTab(t.key)}
            className={`pb-2.5 text-[11px] font-semibold tracking-wider whitespace-nowrap border-b-2 -mb-px transition cursor-pointer ${
              subTab === t.key
                ? 'border-[#222222] text-[#222222]'
                : 'border-transparent text-[#777777] hover:text-[#222222]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* CATEGORY CODES */}
      {subTab === 'categories' && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={newCatName}
              onChange={(e) => setNewCatName(e.target.value)}
              placeholder="Category name (e.g. Palazzo)"
              className="flex-1 min-w-[180px] h-9 px-3 rounded border border-[#E5E5E5] text-xs outline-none focus:border-[#222222]"
            />
            <input
              type="text"
              value={newCatCode}
              onChange={(e) => setNewCatCode(e.target.value.toUpperCase())}
              placeholder="Code (e.g. PLZ)"
              maxLength={5}
              className="w-32 h-9 px-3 rounded border border-[#E5E5E5] text-xs font-mono outline-none focus:border-[#222222]"
            />
            <button
              type="button"
              onClick={handleAddCategory}
              className="h-9 px-3 rounded bg-[#222222] text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add</span>
            </button>
          </div>
          <div className="border border-[#E5E5E5] rounded-lg overflow-hidden max-h-80 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F7F6F3] border-b border-[#E5E5E5] text-[10px] uppercase tracking-wider text-[#777777] sticky top-0">
                <tr>
                  <th className="py-2 px-3">Category</th>
                  <th className="py-2 px-3">Code</th>
                  <th className="py-2 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E5E5]">
                {Object.entries(mappings.categoryCodes)
                  .sort((a, b) => a[0].localeCompare(b[0]))
                  .map(([catName, code]) => (
                    <tr key={catName}>
                      <td className="py-2 px-3 capitalize text-[#222222]">{catName}</td>
                      <td className="py-2 px-3 font-mono font-semibold text-[#222222]">{code}</td>
                      <td className="py-2 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => handleRemoveCategory(catName)}
                          className="p-1 text-[#777777] hover:text-rose-600 cursor-pointer"
                          title="Remove mapping"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* DESIGN CODES (PER CATEGORY) */}
      {subTab === 'designs' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs font-medium text-[#222222]">Category Code:</label>
            <select
              value={selectedCatCode}
              onChange={(e) => setSelectedCatCode(e.target.value)}
              className="h-9 px-3 rounded border border-[#E5E5E5] bg-white text-xs font-mono text-[#222222] outline-none focus:border-[#222222]"
            >
              {uniqueCategoryCodes.map(([code, names]) => (
                <option key={code} value={code}>
                  {code} {names.length > 0 ? `(${names.slice(0, 2).join(', ')})` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={newDesignName}
              onChange={(e) => setNewDesignName(e.target.value)}
              placeholder="Design / Fit (e.g. Straight Fit)"
              className="flex-1 min-w-[180px] h-9 px-3 rounded border border-[#E5E5E5] text-xs outline-none focus:border-[#222222]"
            />
            <input
              type="text"
              value={newDesignCode}
              onChange={(e) => setNewDesignCode(e.target.value.toUpperCase())}
              placeholder="Code (e.g. STF)"
              maxLength={5}
              className="w-32 h-9 px-3 rounded border border-[#E5E5E5] text-xs font-mono outline-none focus:border-[#222222]"
            />
            <button
              type="button"
              onClick={handleAddDesign}
              className="h-9 px-3 rounded bg-[#222222] text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add</span>
            </button>
          </div>
          <div className="border border-[#E5E5E5] rounded-lg overflow-hidden max-h-80 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F7F6F3] border-b border-[#E5E5E5] text-[10px] uppercase tracking-wider text-[#777777] sticky top-0">
                <tr>
                  <th className="py-2 px-3">Design / Fit ({selectedCatCode})</th>
                  <th className="py-2 px-3">Code</th>
                  <th className="py-2 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E5E5]">
                {Object.entries(mappings.designCodesByCategory[selectedCatCode] || {})
                  .sort((a, b) => a[0].localeCompare(b[0]))
                  .map(([dName, dCode]) => (
                    <tr key={dName}>
                      <td className="py-2 px-3 capitalize text-[#222222]">{dName}</td>
                      <td className="py-2 px-3 font-mono font-semibold text-[#222222]">{dCode}</td>
                      <td className="py-2 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => handleRemoveDesign(selectedCatCode, dName)}
                          className="p-1 text-[#777777] hover:text-rose-600 cursor-pointer"
                          title="Remove mapping"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                {Object.keys(mappings.designCodesByCategory[selectedCatCode] || {}).length === 0 && (
                  <tr>
                    <td colSpan={3} className="py-6 text-center text-[#777777]">
                      No design codes configured for {selectedCatCode} yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* COLOUR CODES */}
      {subTab === 'colors' && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={newColorName}
              onChange={(e) => setNewColorName(e.target.value)}
              placeholder="Colour name (e.g. Bottle Green)"
              className="flex-1 min-w-[180px] h-9 px-3 rounded border border-[#E5E5E5] text-xs outline-none focus:border-[#222222]"
            />
            <input
              type="text"
              value={newColorCode}
              onChange={(e) => setNewColorCode(e.target.value.toUpperCase())}
              placeholder="Code (e.g. BTG)"
              maxLength={5}
              className="w-32 h-9 px-3 rounded border border-[#E5E5E5] text-xs font-mono outline-none focus:border-[#222222]"
            />
            <button
              type="button"
              onClick={handleAddColor}
              className="h-9 px-3 rounded bg-[#222222] text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add</span>
            </button>
          </div>
          <div className="border border-[#E5E5E5] rounded-lg overflow-hidden max-h-80 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F7F6F3] border-b border-[#E5E5E5] text-[10px] uppercase tracking-wider text-[#777777] sticky top-0">
                <tr>
                  <th className="py-2 px-3">Colour Name</th>
                  <th className="py-2 px-3">Standard Code</th>
                  <th className="py-2 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E5E5]">
                {Object.entries(mappings.colorCodes)
                  .sort((a, b) => a[0].localeCompare(b[0]))
                  .map(([cName, cCode]) => (
                    <tr key={cName}>
                      <td className="py-2 px-3 capitalize text-[#222222]">{cName}</td>
                      <td className="py-2 px-3 font-mono font-semibold text-[#222222]">{cCode}</td>
                      <td className="py-2 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => handleRemoveColor(cName)}
                          className="p-1 text-[#777777] hover:text-rose-600 cursor-pointer"
                          title="Remove mapping"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SIZE CODES */}
      {subTab === 'sizes' && (
        <div className="space-y-3">
          <p className="text-xs text-[#777777]">
            Numeric sizes are automatically zero-padded to 3 digits (e.g. <span className="font-mono text-[#222222]">38 → 038</span>, <span className="font-mono text-[#222222]">40 → 040</span>). Standard letter sizes follow RedMode&apos;s garment size chart:
          </p>
          <div className="border border-[#E5E5E5] rounded-lg overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F7F6F3] border-b border-[#E5E5E5] text-[10px] uppercase tracking-wider text-[#777777]">
                <tr>
                  <th className="py-2 px-3">Size Label</th>
                  <th className="py-2 px-3">Generated SKU Code</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E5E5]">
                {Object.entries(mappings.sizeCodes || {}).map(([sz, code]) => (
                  <tr key={sz}>
                    <td className="py-2 px-3 uppercase text-[#222222]">{sz}</td>
                    <td className="py-2 px-3 font-mono font-semibold text-[#222222]">{code}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
