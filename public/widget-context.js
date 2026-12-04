import { get, request } from './common.js';

function availableStorage() {
  try {
    return window.sessionStorage;
  } catch {
    const temporary = new Map();
    return {
      getItem: (key) => temporary.get(key) ?? null,
      setItem: (key, value) => temporary.set(key, value),
      removeItem: (key) => temporary.delete(key),
    };
  }
}

function applyBranding({ logoUrl, accentColor, backgroundColor }) {
  if (logoUrl) {
    const logo = get('widget-logo');
    logo.src = logoUrl;
    logo.hidden = false;
  }
  const root = document.documentElement;
  root.classList.add('branded-widget');
  root.style.setProperty('--widget-background', backgroundColor);
  root.style.setProperty('--widget-accent', accentColor);

  const channels = accentColor.slice(1).match(/../g).map((channel) => parseInt(channel, 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  root.style.setProperty('--widget-button-text', luminance > 0.179 ? '#000' : '#fff');
}

export function openWidgetContext() {
  const id = window.location.pathname.match(/^\/widgets\/([\w-]+)/)?.[1];
  const pinnedShopId = new URLSearchParams(window.location.search).get('shopId');
  let shopId = pinnedShopId;
  const scope = id ? ':widget:' + id : pinnedShopId ? ':' + pinnedShopId : '';
  const storage = availableStorage();
  const shopKey = 'bike-widget-shop' + scope;
  const apiPrefix = id ? '/api/widgets/' + id : '/api';
  let fixedWidgetShopId = null;
  let canChooseShop = false;

  function renderShops(shops) {
    if (!Array.isArray(shops) || shops.length === 0) return;
    const picker = get('widget-shop');
    picker.replaceChildren(...shops.map(({ id: optionId, name }) => new Option(name, optionId)));
    if (shopId && shops.some(({ id: optionId }) => optionId === shopId)) {
      picker.value = shopId;
    }
  }

  return {
    scope,
    storage,
    apiPrefix,
    get shopId() { return shopId; },
    get canChooseShop() { return canChooseShop; },
    async load() {
      if (!id) {
        if (!pinnedShopId) {
          const saved = storage.getItem(shopKey);
          if (saved) shopId = saved;
        }
        return;
      }
      const config = await request(apiPrefix);
      applyBranding(config.branding);
      if (config.shops.length === 0) throw new Error('Brak dostępnych punktów.');
      fixedWidgetShopId = config.shopId;
      canChooseShop = !fixedWidgetShopId && config.shops.length > 1;
      const saved = storage.getItem(shopKey);
      shopId = fixedWidgetShopId || (config.shops.some(({ id: sId }) => sId === saved) ? saved : config.shops[0].id);
      renderShops(config.shops);
    },
    syncShops(shops = [], currentShopId) {
      if (currentShopId && !shopId) shopId = currentShopId;
      if (!id) {
        canChooseShop = !pinnedShopId && shops.length > 1;
        if (canChooseShop && !shops.some(({ id: sId }) => sId === shopId)) {
          shopId = shops[0].id;
        }
        renderShops(shops);
      } else if (canChooseShop && shops.length > 1) {
        renderShops(shops);
      }
    },
    selectShop(selected) {
      shopId = selected;
      storage.setItem(shopKey, selected);
    },
    showPicker(visible) {
      const showSelect = Boolean(visible && canChooseShop);
      get('shop-picker').hidden = !showSelect;
      get('shop-badge').classList.toggle('sr-only', showSelect);
    },
  };
}
