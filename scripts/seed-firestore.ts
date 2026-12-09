import { getAdminFirestore, stripUndefinedDeep } from '../server/firestoreStore.ts';
import { sanitizeSettingsForPublicClient } from '../server/commerceSecurity.ts';
import {
  INITIAL_PRODUCTS,
  INITIAL_CATEGORIES,
  INITIAL_BANNERS,
  INITIAL_SETTINGS,
} from '../src/data/initialData.ts';

async function seed() {
  console.log('--- Starting Firestore Cloud Seeding (Admin SDK) ---');
  const db = getAdminFirestore();
  if (!db) {
    throw new Error('Firebase Admin Firestore is not initialized. Check project configuration and credentials.');
  }

  // 1. Check system_deletions
  const delDocRef = db.collection('settings').doc('system_deletions');
  const delSnap = await delDocRef.get();
  let deletedProductIds: string[] = [];
  if (delSnap.exists) {
    deletedProductIds = (delSnap.data()?.deletedProductIds as string[]) || [];
    console.log('Existing deleted products count:', deletedProductIds.length);
  } else {
    await delDocRef.set({
      deletedProductIds: [],
      deletedCategoryIds: [],
      deletedBannerIds: [],
      updatedAt: new Date().toISOString(),
    });
    console.log('Created settings/system_deletions doc.');
  }

  // 2. Seed Products
  const prodSnap = await db.collection('products').get();
  const existingProdIds = new Set(prodSnap.docs.map((d) => d.id));
  console.log(`Found ${existingProdIds.size} existing products in Firestore.`);

  let seededProds = 0;
  for (const prod of INITIAL_PRODUCTS) {
    if (!existingProdIds.has(prod.id) && !deletedProductIds.includes(prod.id)) {
      await db.collection('products').doc(prod.id).set(stripUndefinedDeep(prod), { merge: true });
      seededProds++;
    }
  }
  console.log(`Seeded ${seededProds} initial products into Firestore.`);

  // 3. Seed Categories
  const catSnap = await db.collection('categories').get();
  const existingCatIds = new Set(catSnap.docs.map((d) => d.id));
  console.log(`Found ${existingCatIds.size} existing categories in Firestore.`);

  let seededCats = 0;
  for (const cat of INITIAL_CATEGORIES) {
    if (!existingCatIds.has(cat.id)) {
      await db.collection('categories').doc(cat.id).set(stripUndefinedDeep(cat), { merge: true });
      seededCats++;
    }
  }
  console.log(`Seeded ${seededCats} initial categories into Firestore.`);

  // 4. Seed Banners
  const bannerSnap = await db.collection('banners').get();
  const existingBannerIds = new Set(bannerSnap.docs.map((d) => d.id));
  console.log(`Found ${existingBannerIds.size} existing banners in Firestore.`);

  let seededBanners = 0;
  for (const banner of INITIAL_BANNERS) {
    if (!existingBannerIds.has(banner.id)) {
      await db.collection('banners').doc(banner.id).set(stripUndefinedDeep(banner), { merge: true });
      seededBanners++;
    }
  }
  console.log(`Seeded ${seededBanners} initial banners into Firestore.`);

  // 5. Seed / Update Sanitized Public Store Settings
  const settingsDocRef = db.collection('settings').doc('store_settings');
  const settingsSnap = await settingsDocRef.get();
  if (!settingsSnap.exists) {
    await settingsDocRef.set(stripUndefinedDeep(sanitizeSettingsForPublicClient(INITIAL_SETTINGS)));
    console.log('Seeded initial sanitized settings to settings/store_settings.');
  } else {
    await settingsDocRef.set(
      stripUndefinedDeep({
        storeName: 'RedMode',
        storeAddress: '1807 Zakir Hussain Colony, Meerut, Uttar Pradesh, 250002, India',
        whatsappNumber: '7302797464',
        supportEmail: 'MyRedMode@gmail.com',
      }),
      { merge: true }
    );
    console.log('Updated official company details in settings/store_settings.');
  }

  console.log('--- Firestore Cloud Seeding Complete! ---');
  process.exit(0);
}

seed().catch((err) => {
  console.error('Seeding error:', err);
  process.exit(1);
});
