export type SponsorAsset = {
  id: string;
  name: string;
  blob: Blob;
  createdAt: number;
};

export type SponsorAssetInfo = Pick<SponsorAsset, 'id' | 'name' | 'createdAt'>;

// Some WebKit storage contexts support ArrayBuffer but reject Blob/File writes.
type StoredSponsorAsset = SponsorAsset | (SponsorAssetInfo & { bytes: ArrayBuffer; mimeType: string });

export type SponsorSettings = {
  enabled: boolean;
  selectedAssetId: string | null;
};

export type SponsorState = SponsorSettings & {
  assets: SponsorAssetInfo[];
};

import { readLocalStorage, writeLocalStorage } from './utils/storage';

const DATABASE_NAME = 'marble-roulette-sponsors';
const DATABASE_VERSION = 1;
const ASSET_STORE_NAME = 'assets';
const SETTINGS_STORAGE_KEY = 'mbr_sponsor_settings';

class SponsorStorage {
  private databasePromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.databasePromise) return this.databasePromise;

    const databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is not supported'));
        return;
      }

      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(ASSET_STORE_NAME)) {
          request.result.createObjectStore(ASSET_STORE_NAME, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        const reset = () => {
          database.close();
          if (this.databasePromise === databasePromise) this.databasePromise = null;
        };
        database.onversionchange = reset;
        database.onclose = reset;
        resolve(database);
      };
      request.onerror = () => reject(request.error ?? new Error('Failed to open sponsor storage'));
    }).catch((error) => {
      this.databasePromise = null;
      throw error;
    });

    this.databasePromise = databasePromise;
    return databasePromise;
  }

  private async request<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await this.open();

    return new Promise((resolve, reject) => {
      try {
        const transaction = database.transaction(ASSET_STORE_NAME, mode);
        const request = operation(transaction.objectStore(ASSET_STORE_NAME));
        let result!: T;
        let requestCompleted = false;
        request.onsuccess = () => {
          result = request.result;
          requestCompleted = true;
        };
        request.onerror = () => reject(request.error ?? new Error('Sponsor storage request failed'));
        transaction.oncomplete = () => {
          if (requestCompleted) resolve(result);
        };
        transaction.onerror = () => reject(transaction.error ?? new Error('Sponsor storage transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Sponsor storage transaction aborted'));
      } catch (error) {
        reject(error);
      }
    });
  }

  async listAssets(): Promise<SponsorAssetInfo[]> {
    const assets = await this.request<StoredSponsorAsset[]>('readonly', (store) => store.getAll());
    return assets.map(({ id, name, createdAt }) => ({ id, name, createdAt }));
  }

  async getAsset(id: string): Promise<SponsorAsset | undefined> {
    const asset = await this.request<StoredSponsorAsset | undefined>('readonly', (store) => store.get(id));
    if (!asset || 'blob' in asset) return asset;
    const { bytes, mimeType, ...info } = asset;
    return { ...info, blob: new Blob([bytes], { type: mimeType }) };
  }

  async putAsset(asset: SponsorAsset): Promise<IDBValidKey> {
    try {
      return await this.request('readwrite', (store) => store.put(asset));
    } catch (error) {
      if (!(error instanceof DOMException) || (error.name !== 'UnknownError' && error.name !== 'DataCloneError')) {
        throw error;
      }
      const { blob, ...info } = asset;
      const fallback: StoredSponsorAsset = { ...info, bytes: await blob.arrayBuffer(), mimeType: blob.type };
      return this.request('readwrite', (store) => store.put(fallback));
    }
  }

  deleteAsset(id: string): Promise<undefined> {
    return this.request('readwrite', (store) => store.delete(id));
  }
}

export class SponsorManager {
  private readonly storage = new SponsorStorage();
  private readonly readyPromise: Promise<void>;
  private settings: SponsorSettings;
  private assetListPromise: Promise<void> | null = null;
  private assets: SponsorAssetInfo[] = [];
  private image: HTMLImageElement | null = null;
  private imageObjectUrl: string | null = null;
  private imageLoadVersion = 0;

  constructor() {
    this.settings = this.loadSettings();
    this.readyPromise = this.loadSelectedImage();
  }

  get renderImage(): HTMLImageElement | null {
    return this.settings.enabled ? this.image : null;
  }

  async getState(): Promise<SponsorState> {
    await this.ensureAssets();
    return {
      ...this.settings,
      assets: this.assets.map(({ id, name, createdAt }) => ({ id, name, createdAt })),
    };
  }

  async addAsset(file: File): Promise<SponsorAssetInfo> {
    await this.ensureAssets();
    if (!file || file.size <= 0) throw new Error('Sponsor image is empty');

    const asset: SponsorAsset = {
      id: this.createId(),
      name: file.name || 'Sponsor',
      blob: file,
      createdAt: Date.now(),
    };
    await this.storage.putAsset(asset);
    this.assets.push({ id: asset.id, name: asset.name, createdAt: asset.createdAt });
    this.sortAssets();

    if (!this.settings.selectedAssetId) {
      this.settings.selectedAssetId = asset.id;
      this.saveSettings();
      await this.loadSelectedImage(asset);
    }

    return { id: asset.id, name: asset.name, createdAt: asset.createdAt };
  }

  async selectAsset(assetId: string | null): Promise<void> {
    await this.ensureAssets();
    const asset = assetId ? this.assets.find((candidate) => candidate.id === assetId) : undefined;
    if (this.settings.selectedAssetId === assetId && this.image) return;
    this.settings.selectedAssetId = asset?.id ?? null;
    this.saveSettings();
    await this.loadSelectedImage();
  }

  async deleteAsset(assetId: string): Promise<void> {
    await this.ensureAssets();
    const asset = this.assets.find((candidate) => candidate.id === assetId);
    if (!asset) return;

    await this.storage.deleteAsset(assetId);
    this.assets = this.assets.filter((candidate) => candidate.id !== assetId);
    if (this.settings.selectedAssetId === assetId) {
      this.settings.selectedAssetId = null;
      this.saveSettings();
      await this.loadSelectedImage();
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.readyPromise;
    if (this.settings.enabled === enabled && (!enabled || this.image)) return;
    this.settings.enabled = enabled === true;
    this.saveSettings();
    await this.loadSelectedImage();
  }

  private async ensureAssets(): Promise<void> {
    await this.readyPromise;
    this.assetListPromise ??= this.loadAssets();
    return this.assetListPromise;
  }

  private async loadAssets(): Promise<void> {
    try {
      this.assets = await this.storage.listAssets();
      this.sortAssets();
    } catch (error) {
      console.warn('Sponsor storage unavailable', error);
      this.assetListPromise = null;
      // A temporary storage failure must not erase the saved selection.
      return;
    }

    if (this.settings.selectedAssetId && !this.assets.some((asset) => asset.id === this.settings.selectedAssetId)) {
      this.settings.selectedAssetId = null;
      this.saveSettings();
      this.clearImage();
    }
  }

  private async loadSelectedImage(uploaded?: SponsorAsset): Promise<void> {
    const loadVersion = ++this.imageLoadVersion;
    this.clearImage();
    const { enabled, selectedAssetId } = this.settings;
    if (!enabled || !selectedAssetId) return;

    try {
      const asset = uploaded ?? (await this.storage.getAsset(selectedAssetId));
      if (loadVersion !== this.imageLoadVersion) return;
      if (!asset) {
        this.assets = this.assets.filter((item) => item.id !== selectedAssetId);
        this.settings.selectedAssetId = null;
        this.saveSettings();
        return;
      }

      this.imageObjectUrl = URL.createObjectURL(asset.blob);
      const image = await this.loadImage(this.imageObjectUrl);
      if (loadVersion === this.imageLoadVersion) this.image = image;
    } catch (error) {
      if (loadVersion !== this.imageLoadVersion) return;
      this.clearImage();
      console.warn('Sponsor image unavailable', error);
    }
  }

  private loadImage(objectUrl: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.addEventListener('load', () => resolve(image));
      image.addEventListener('error', () => reject(new Error('Failed to load sponsor image')));
      image.src = objectUrl;
    });
  }

  private clearImage(): void {
    if (this.imageObjectUrl) URL.revokeObjectURL(this.imageObjectUrl);
    this.imageObjectUrl = null;
    this.image = null;
  }

  private sortAssets(): void {
    this.assets.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  private createId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  private loadSettings(): SponsorSettings {
    try {
      const value = readLocalStorage(SETTINGS_STORAGE_KEY);
      if (!value) return { enabled: false, selectedAssetId: null };
      const parsed = JSON.parse(value) as { enabled?: unknown; selectedAssetId?: unknown };
      return {
        enabled: parsed.enabled === true,
        selectedAssetId: typeof parsed.selectedAssetId === 'string' ? parsed.selectedAssetId : null,
      };
    } catch {
      return { enabled: false, selectedAssetId: null };
    }
  }

  private saveSettings(): void {
    writeLocalStorage(SETTINGS_STORAGE_KEY, JSON.stringify(this.settings));
  }
}
