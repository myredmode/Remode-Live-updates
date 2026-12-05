import React, { useState, useMemo, useEffect } from 'react';
import {
  X,
  MapPin,
  Shirt,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Check,
  Info,
} from 'lucide-react';
import { CustomerAddress, Order, Product } from '../types';
import { useStore } from '../context/StoreContext';

interface CustomerEditOrderModalProps {
  order: Order;
  isOpen: boolean;
  onClose: () => void;
  requesterMobile?: string;
  onSuccess?: (updatedOrder: Order, message: string) => void;
}

interface EditableItemState {
  index: number;
  productId: string;
  name: string;
  quantity: number;
  price: number;
  originalSize: string;
  originalColor: string;
  size: string;
  color: string;
  image: string;
}

export const CustomerEditOrderModal: React.FC<CustomerEditOrderModalProps> = ({
  order,
  isOpen,
  onClose,
  requesterMobile,
  onSuccess,
}) => {
  const { products, userProfile, updateCustomerOrderBeforeDispatch } = useStore();

  const [activeSection, setActiveSection] = useState<'items' | 'address'>('items');
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [editableItems, setEditableItems] = useState<EditableItemState[]>([]);
  const [addressForm, setAddressForm] = useState<CustomerAddress>({
    name: '',
    mobile: '',
    email: '',
    country: 'India',
    house: '',
    street: '',
    city: '',
    state: '',
    pincode: '',
    landmark: '',
  });

  useEffect(() => {
    if (!isOpen || !order) return;
    setErrorMsg(null);
    setActiveSection('items');
    setEditableItems(
      (order.items || []).map((it, idx) => ({
        index: idx,
        productId: it.productId,
        name: it.name,
        quantity: it.quantity,
        price: it.price,
        originalSize: it.size || 'Free size',
        originalColor: it.color || '',
        size: it.size || 'Free size',
        color: it.color || '',
        image: it.image,
      }))
    );
    setAddressForm({
      name: order.customer?.name || '',
      mobile: order.customer?.mobile || order.customer?.phone || '',
      email: order.customer?.email || '',
      country: order.customer?.country || 'India',
      house: order.customer?.house || order.customer?.address || '',
      street: order.customer?.street || '',
      city: order.customer?.city || '',
      state: order.customer?.state || '',
      pincode: order.customer?.pincode || '',
      landmark: order.customer?.landmark || '',
    });
  }, [isOpen, order]);

  const productMap = useMemo(() => {
    const map = new Map<string, Product>();
    products.forEach((p) => map.set(p.id, p));
    return map;
  }, [products]);

  const getAvailableColors = (prod?: Product, currentColor?: string) => {
    if (!prod) {
      return currentColor ? [{ name: currentColor, hex: '#27272a', image: undefined }] : [];
    }
    const opts = Array.isArray(prod.colorOptions) ? prod.colorOptions : [];
    if (opts.length > 0) return opts;
    if (prod.color) {
      return [{ name: prod.color, hex: '#27272a', image: prod.mainImage }];
    }
    if (currentColor) {
      return [{ name: currentColor, hex: '#27272a', image: prod.mainImage }];
    }
    return [];
  };

  const getSizesAndStockForItem = (item: EditableItemState, prod?: Product) => {
    if (!prod) {
      return {
        sizes: [item.originalSize],
        stockMap: { [item.originalSize]: Math.max(item.quantity, 1) } as Record<string, number>,
      };
    }

    const matchedColor =
      item.color && Array.isArray(prod.colorOptions)
        ? prod.colorOptions.find((c) => c.name.toLowerCase() === item.color.toLowerCase())
        : undefined;

    const sizeList =
      (matchedColor?.sizes && matchedColor.sizes.length > 0
        ? matchedColor.sizes
        : prod.sizes && prod.sizes.length > 0
        ? prod.sizes
        : Object.keys(prod.stockBySize || {})) || [];

    const uniqueSizes = Array.from(
      new Set([...sizeList, item.originalSize].filter(Boolean))
    );

    const stockMap: Record<string, number> =
      matchedColor?.stockBySize && Object.keys(matchedColor.stockBySize).length > 0
        ? { ...matchedColor.stockBySize }
        : { ...(prod.stockBySize || {}) };

    return { sizes: uniqueSizes, stockMap };
  };

  const handleSelectColor = (itemIndex: number, colorName: string) => {
    setErrorMsg(null);
    setEditableItems((prev) =>
      prev.map((it) => {
        if (it.index !== itemIndex) return it;
        const prod = productMap.get(it.productId);
        const variant = prod?.colorOptions?.find(
          (c) => c.name.toLowerCase() === colorName.toLowerCase()
        );
        const nextImage = variant?.image || variant?.images?.[0] || prod?.mainImage || it.image;

        // Keep current size if available in new color, otherwise select first available size
        const variantSizes =
          variant?.sizes && variant.sizes.length > 0
            ? variant.sizes
            : prod?.sizes || [it.size];
        const variantStock =
          variant?.stockBySize && Object.keys(variant.stockBySize).length > 0
            ? variant.stockBySize
            : prod?.stockBySize || {};

        const isCurrentSizeValid =
          variantSizes.includes(it.size) &&
          ((it.size === it.originalSize && colorName.toLowerCase() === it.originalColor.toLowerCase()) ||
            (variantStock[it.size] ?? 1) >= it.quantity);

        let nextSize = it.size;
        if (!isCurrentSizeValid) {
          const firstInStock = variantSizes.find((sz) => (variantStock[sz] ?? 1) >= it.quantity);
          nextSize = firstInStock || variantSizes[0] || it.size;
        }

        return {
          ...it,
          color: colorName,
          size: nextSize,
          image: nextImage,
        };
      })
    );
  };

  const handleSelectSize = (itemIndex: number, nextSize: string) => {
    setErrorMsg(null);
    setEditableItems((prev) =>
      prev.map((it) => (it.index === itemIndex ? { ...it, size: nextSize } : it))
    );
  };

  const handleApplySavedAddress = (saved: CustomerAddress) => {
    setErrorMsg(null);
    setAddressForm({
      name: saved.name || addressForm.name,
      mobile: saved.mobile || saved.phone || addressForm.mobile,
      email: saved.email || addressForm.email || '',
      country: saved.country || 'India',
      house: saved.house || saved.address || '',
      street: saved.street || '',
      city: saved.city || '',
      state: saved.state || '',
      pincode: saved.pincode || '',
      landmark: saved.landmark || '',
    });
  };

  const hasItemChanges = editableItems.some(
    (it) =>
      it.size !== it.originalSize ||
      (it.color || '').toLowerCase() !== (it.originalColor || '').toLowerCase()
  );

  const hasAddressChanges =
    (addressForm.name || '').trim() !== (order.customer?.name || '').trim() ||
    (addressForm.mobile || '').trim() !== (order.customer?.mobile || order.customer?.phone || '').trim() ||
    (addressForm.house || '').trim() !== (order.customer?.house || order.customer?.address || '').trim() ||
    (addressForm.street || '').trim() !== (order.customer?.street || '').trim() ||
    (addressForm.landmark || '').trim() !== (order.customer?.landmark || '').trim() ||
    (addressForm.city || '').trim() !== (order.customer?.city || '').trim() ||
    (addressForm.state || '').trim() !== (order.customer?.state || '').trim() ||
    (addressForm.pincode || '').trim() !== (order.customer?.pincode || '').trim();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!hasItemChanges && !hasAddressChanges) {
      setErrorMsg('No changes made yet. Update a size, color, or delivery address field to save.');
      return;
    }

    if (hasAddressChanges) {
      const cleanPin = (addressForm.pincode || '').replace(/\D/g, '');
      const cleanPhone = (addressForm.mobile || '').replace(/\D/g, '').slice(-10);
      if (!addressForm.name.trim() || !addressForm.house?.trim() || !addressForm.city.trim() || !addressForm.state.trim()) {
        setActiveSection('address');
        setErrorMsg('Please fill in Full Name, Flat/House No., City, and State.');
        return;
      }
      if (cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
        setActiveSection('address');
        setErrorMsg('Please enter a valid 10-digit Indian mobile number.');
        return;
      }
      if ((addressForm.country || 'India').toLowerCase() === 'india' && cleanPin.length !== 6) {
        setActiveSection('address');
        setErrorMsg('Please enter a valid 6-digit Indian PIN code.');
        return;
      }
    }

    setIsSaving(true);
    try {
      const result = await updateCustomerOrderBeforeDispatch(
        order.id,
        {
          customer: hasAddressChanges
            ? {
                ...addressForm,
                name: addressForm.name.trim(),
                mobile: addressForm.mobile.replace(/\D/g, '').slice(-10),
                house: (addressForm.house || '').trim(),
                street: (addressForm.street || '').trim(),
                landmark: (addressForm.landmark || '').trim(),
                city: addressForm.city.trim(),
                state: addressForm.state.trim(),
                pincode: addressForm.pincode.trim(),
                country: (addressForm.country || 'India').trim(),
              }
            : undefined,
          items: hasItemChanges
            ? editableItems.map((it) => ({
                index: it.index,
                size: it.size,
                color: it.color || undefined,
                image: it.image,
              }))
            : undefined,
        },
        requesterMobile
      );

      if (!result.success) {
        setErrorMsg(result.message);
        return;
      }

      if (onSuccess && result.order) {
        onSuccess(result.order, result.message);
      }
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to update order right now. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  if (!isOpen) return null;

  const hasAwb = Boolean(order.awb_number || order.shipmozo?.awb);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
      onClick={() => {
        if (!isSaving) onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="bg-white border border-zinc-200 w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden text-xs font-sans"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200 flex items-center justify-between bg-zinc-50/70 shrink-0">
          <div>
            <h3 className="text-sm font-bold uppercase tracking-wider text-zinc-950">
              Modify Order {order.id}
            </h3>
            <p className="text-[11px] text-zinc-500 mt-0.5">
              Update size, color, or delivery address before your parcel is dispatched.
            </p>
          </div>
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            aria-label="Close edit order modal"
            className="p-1.5 text-zinc-400 hover:text-zinc-900 hover:bg-zinc-200/70 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Section Tabs */}
        <div className="grid grid-cols-2 border-b border-zinc-200 bg-white shrink-0">
          <button
            type="button"
            onClick={() => setActiveSection('items')}
            className={`py-3 px-4 text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2 border-b-2 transition cursor-pointer ${
              activeSection === 'items'
                ? 'border-zinc-950 text-zinc-950 bg-zinc-50/50'
                : 'border-transparent text-zinc-500 hover:text-zinc-900'
            }`}
          >
            <Shirt className="w-3.5 h-3.5" />
            <span>Size &amp; Color</span>
            {hasItemChanges && (
              <span className="w-2 h-2 rounded-full bg-emerald-600" aria-label="Modified" />
            )}
          </button>
          <button
            type="button"
            onClick={() => setActiveSection('address')}
            className={`py-3 px-4 text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2 border-b-2 transition cursor-pointer ${
              activeSection === 'address'
                ? 'border-zinc-950 text-zinc-950 bg-zinc-50/50'
                : 'border-transparent text-zinc-500 hover:text-zinc-900'
            }`}
          >
            <MapPin className="w-3.5 h-3.5" />
            <span>Delivery Address</span>
            {hasAddressChanges && (
              <span className="w-2 h-2 rounded-full bg-emerald-600" aria-label="Modified" />
            )}
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <span>{errorMsg}</span>
            </div>
          )}

          {hasAwb && (
            <div className="p-3 bg-amber-50 border border-amber-200 text-amber-900 text-[11px] flex items-start gap-2 leading-relaxed">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
              <span>
                Your shipment label is queued for pickup, but the parcel has not been dispatched yet. Saving changes will immediately alert our packing team before courier handover.
              </span>
            </div>
          )}

          {/* TAB 1: SIZE & COLOR */}
          {activeSection === 'items' && (
            <div className="space-y-4">
              {editableItems.map((item) => {
                const prod = productMap.get(item.productId);
                const colorOptions = getAvailableColors(prod, item.color);
                const { sizes, stockMap } = getSizesAndStockForItem(item, prod);
                const sizeChanged = item.size !== item.originalSize;
                const colorChanged =
                  (item.color || '').toLowerCase() !== (item.originalColor || '').toLowerCase();

                return (
                  <div
                    key={item.index}
                    className="border border-zinc-200 p-4 space-y-3.5 bg-white"
                  >
                    <div className="flex items-start gap-3.5">
                      <img
                        src={item.image}
                        alt={item.name}
                        className="w-16 h-20 object-cover object-top border border-zinc-200 bg-zinc-50 shrink-0"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <h4 className="text-xs font-bold uppercase text-zinc-950 leading-snug">
                          {item.name}
                        </h4>
                        <p className="text-[11px] text-zinc-500">
                          Qty: <strong className="text-zinc-800">{item.quantity}</strong> •{' '}
                          Original: <strong className="text-zinc-800">{item.originalSize}</strong>
                          {item.originalColor ? ` / ${item.originalColor}` : ''}
                        </p>
                        {(sizeChanged || colorChanged) && (
                          <div className="inline-flex flex-wrap items-center gap-1.5 pt-0.5">
                            {sizeChanged && (
                              <span className="px-2 py-0.5 bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-bold uppercase">
                                Size: {item.originalSize} → {item.size}
                              </span>
                            )}
                            {colorChanged && (
                              <span className="px-2 py-0.5 bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-bold uppercase">
                                Color: {item.originalColor || 'Default'} → {item.color}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Color Selector */}
                    {colorOptions.length > 1 && (
                      <div className="space-y-1.5 pt-2 border-t border-zinc-100">
                        <label className="block text-[11px] font-bold uppercase tracking-wider text-zinc-700">
                          Color: <span className="text-zinc-950">{item.color || colorOptions[0].name}</span>
                        </label>
                        <div className="flex flex-wrap gap-2">
                          {colorOptions.map((col) => {
                            const isSelected =
                              (item.color || '').toLowerCase() === col.name.toLowerCase();
                            return (
                              <button
                                key={col.name}
                                type="button"
                                onClick={() => handleSelectColor(item.index, col.name)}
                                className={`px-2.5 py-1.5 border text-[11px] font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                                  isSelected
                                    ? 'border-zinc-950 bg-zinc-950 text-white'
                                    : 'border-zinc-300 bg-white text-zinc-800 hover:border-zinc-900'
                                }`}
                              >
                                <span
                                  className="w-3 h-3 rounded-full border border-black/15 shrink-0"
                                  style={{ backgroundColor: col.hex || '#3f3f46' }}
                                />
                                <span>{col.name}</span>
                                {isSelected && <Check className="w-3 h-3" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Size Selector */}
                    <div className="space-y-1.5 pt-2 border-t border-zinc-100">
                      <label className="block text-[11px] font-bold uppercase tracking-wider text-zinc-700">
                        Select Size
                      </label>
                      <div className="flex flex-wrap gap-2">
                        {sizes.map((sz) => {
                          const isSameAsOriginal =
                            sz === item.originalSize &&
                            (item.color || '').toLowerCase() === (item.originalColor || '').toLowerCase();
                          const availableQty =
                            stockMap[sz] !== undefined ? Number(stockMap[sz]) : 99;
                          const isOutOfStock = !isSameAsOriginal && availableQty < item.quantity;
                          const isSelected = item.size === sz;

                          return (
                            <button
                              key={sz}
                              type="button"
                              disabled={isOutOfStock}
                              onClick={() => handleSelectSize(item.index, sz)}
                              title={
                                isOutOfStock
                                  ? `Size ${sz} is currently out of stock`
                                  : `Select size ${sz}`
                              }
                              className={`min-w-[44px] px-3 py-1.5 border text-xs font-bold transition ${
                                isSelected
                                  ? 'border-zinc-950 bg-zinc-950 text-white cursor-pointer'
                                  : isOutOfStock
                                  ? 'border-zinc-200 bg-zinc-100 text-zinc-400 line-through cursor-not-allowed'
                                  : 'border-zinc-300 bg-white text-zinc-900 hover:border-zinc-950 cursor-pointer'
                              }`}
                            >
                              {sz}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* TAB 2: DELIVERY ADDRESS */}
          {activeSection === 'address' && (
            <div className="space-y-4">
              {userProfile.savedAddresses && userProfile.savedAddresses.length > 0 && (
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-zinc-600">
                    Quick Fill from Saved Addresses
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {userProfile.savedAddresses.map((saved, i) => (
                      <button
                        key={i}
                        type="button"
                        onClick={() => handleApplySavedAddress(saved)}
                        className="px-3 py-1.5 border border-zinc-300 hover:border-zinc-950 bg-zinc-50 hover:bg-white text-[11px] font-medium text-zinc-800 transition cursor-pointer text-left"
                      >
                        <strong className="uppercase">{saved.name}</strong> — {saved.city} ({saved.pincode})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block font-bold uppercase text-zinc-700 mb-1">
                    Full Name *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={addressForm.name}
                    onChange={(e) => setAddressForm({ ...addressForm, name: e.target.value })}
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold uppercase text-zinc-700 mb-1">
                    Delivery Mobile Number *
                  </label>
                  <input
                    type="tel"
                    required
                    maxLength={10}
                    value={addressForm.mobile}
                    onChange={(e) =>
                      setAddressForm({
                        ...addressForm,
                        mobile: e.target.value.replace(/\D/g, '').slice(0, 10),
                      })
                    }
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none font-mono"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-bold uppercase text-zinc-700 mb-1">
                    Flat / House No. / Building *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={150}
                    value={addressForm.house || ''}
                    onChange={(e) => setAddressForm({ ...addressForm, house: e.target.value })}
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-bold uppercase text-zinc-700 mb-1">
                    Street / Area / Colony *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={150}
                    value={addressForm.street || ''}
                    onChange={(e) => setAddressForm({ ...addressForm, street: e.target.value })}
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-bold uppercase text-zinc-700 mb-1">
                    Landmark (Optional)
                  </label>
                  <input
                    type="text"
                    maxLength={120}
                    value={addressForm.landmark || ''}
                    onChange={(e) => setAddressForm({ ...addressForm, landmark: e.target.value })}
                    placeholder="Near school, temple, metro station, etc."
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold uppercase text-zinc-700 mb-1">City *</label>
                  <input
                    type="text"
                    required
                    maxLength={60}
                    value={addressForm.city}
                    onChange={(e) => setAddressForm({ ...addressForm, city: e.target.value })}
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold uppercase text-zinc-700 mb-1">State *</label>
                  <input
                    type="text"
                    required
                    maxLength={60}
                    value={addressForm.state}
                    onChange={(e) => setAddressForm({ ...addressForm, state: e.target.value })}
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold uppercase text-zinc-700 mb-1">
                    PIN Code *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={10}
                    value={addressForm.pincode}
                    onChange={(e) =>
                      setAddressForm({
                        ...addressForm,
                        pincode: e.target.value.replace(/[^\dA-Za-z -]/g, ''),
                      })
                    }
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none font-mono"
                  />
                </div>
                <div>
                  <label className="block font-bold uppercase text-zinc-700 mb-1">
                    Country *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={60}
                    value={addressForm.country || 'India'}
                    onChange={(e) => setAddressForm({ ...addressForm, country: e.target.value })}
                    className="w-full px-3 py-2 bg-white border border-zinc-300 focus:border-zinc-950 outline-none"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-zinc-200 bg-zinc-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
          <div className="text-[11px] text-zinc-500 flex items-center gap-1.5">
            {hasItemChanges || hasAddressChanges ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span className="text-emerald-800 font-medium">
                  {[hasItemChanges ? 'Size/Color' : null, hasAddressChanges ? 'Delivery Address' : null]
                    .filter(Boolean)
                    .join(' & ')}{' '}
                  ready to update
                </span>
              </>
            ) : (
              <span>Make changes to size, color, or address above.</span>
            )}
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={onClose}
              className="px-4 py-2.5 border border-zinc-300 bg-white hover:bg-zinc-50 text-zinc-800 font-bold uppercase tracking-wider transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSaving || (!hasItemChanges && !hasAddressChanges)}
              className="px-5 py-2.5 bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 text-white font-bold uppercase tracking-wider transition flex items-center gap-1.5 cursor-pointer"
            >
              {isSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{isSaving ? 'Saving...' : 'Save Order Updates'}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
