'use server';

import { usesCloudflareBackend } from '@/lib/cloudflare/config';
import { cloudflareStorage } from '@/lib/cloudflare/storage';
import { revalidatePath } from 'next/cache';
import { requireContentAdmin } from '@/lib/content-admin';
import { createAdminClient } from '@/lib/supabase/admin';
import { validateStripeOneTimePrice } from '@/lib/billing/stripe';
import { editorials, models } from '@/lib/content';
import { createR2UploadUrl, deleteR2Object, isR2MediaConfigured, R2_MEDIA_BUCKET_MARKER } from '@/lib/member-media-r2';

const allowedImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);
const maxImageBytes = 20 * 1024 * 1024;

function safeExtension(fileName: string, contentType: string) {
  const ext = fileName.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || '';
  const allowed = new Map([['jpeg', 'jpg'], ['jpg', 'jpg'], ['png', 'png'], ['webp', 'webp'], ['avif', 'avif']]);
  if (!allowedImageTypes.has(contentType) || !allowed.has(ext)) return null;
  return allowed.get(ext) || null;
}

export async function createCatalogueUploadTarget(input: {
  catalogueId: string;
  fileName: string;
  contentType: string;
  size: number;
}) {
  await requireContentAdmin();
  if (!/^[0-9a-f-]{36}$/i.test(input.catalogueId)) return { error: 'Choose a valid catalogue.' };
  if (!Number.isFinite(input.size) || input.size <= 0 || input.size > maxImageBytes) {
    return { error: 'Each image must be no larger than 20 MB.' };
  }
  const extension = safeExtension(input.fileName, input.contentType);
  if (!extension) return { error: 'Upload JPEG, PNG, WebP, or AVIF images.' };

  const admin = createAdminClient();
  const { data: catalogue } = await admin.from('catalogues').select('id').eq('id', input.catalogueId).maybeSingle();
  if (!catalogue) return { error: 'Catalogue not found.' };
  const path = `${input.catalogueId}/${crypto.randomUUID()}.${extension}`;
  if (isR2MediaConfigured()) {
    try {
      return { path, bucket: 'member-media-r2' as const, uploadUrl: await createR2UploadUrl(path) };
    } catch (error) {
      console.error('R2 upload URL creation failed:', error);
      return { error: 'Could not prepare a Cloudflare upload. Check the R2 credentials in the server environment.' };
    }
  }
  if (usesCloudflareBackend()) return { error: 'Private image uploads are temporarily unavailable.' };
  const { data, error } = await admin.storage.from('member-media').createSignedUploadUrl(path, { upsert: false });
  if (error || !data?.token) return { error: 'Could not prepare a secure upload. Check the private Supabase storage bucket.' };
  return { path, bucket: 'member-media' as const, token: data.token };
}

export async function createEditorialUploadTarget(input: {
  slug: string;
  fileName: string;
  contentType: string;
  size: number;
}) {
  await requireContentAdmin();
  const base = editorials.find((item) => item.slug === input.slug);
  if (!base) return { error: 'Choose an existing editorial.' };
  if (!Number.isFinite(input.size) || input.size <= 0 || input.size > maxImageBytes) {
    return { error: 'Each image must be no larger than 20 MB.' };
  }
  const extension = safeExtension(input.fileName, input.contentType);
  if (!extension) return { error: 'Upload JPEG, PNG, WebP, or AVIF images.' };

  const admin = createAdminClient();
  const { data: existing, error: lookupError } = await admin.from('editorial_stories')
    .select('slug').eq('slug', input.slug).maybeSingle();
  if (lookupError) return { error: 'Editorial storage is not ready. Apply the editorial studio migration in Supabase.' };
  if (!existing) {
    const { error: seedError } = await admin.from('editorial_stories').insert({
      slug: base.slug,
      title: base.title,
      location: base.location,
      model: base.model,
      deck: base.cardDescription,
      body: base.body || [base.intro],
      photographer: base.photographer,
      release_date: base.date,
      status: 'published',
    });
    if (seedError) return { error: 'Could not prepare this editorial for editing.' };
  }

  const path = `${input.slug}/${crypto.randomUUID()}.${extension}`;
  if (usesCloudflareBackend()) {
    const { data, error } = await cloudflareStorage('editorial-media').createSignedUploadUrl(path);
    if (error || !data) return { error: 'Image uploads are temporarily unavailable.' };
    return { path, uploadUrl: data.signedUrl };
  }
  const { data, error } = await admin.storage.from('editorial-media').createSignedUploadUrl(path, { upsert: false });
  if (error || !data?.token) return { error: 'Could not prepare a private upload. Check the editorial-media bucket in Supabase.' };
  return { path, token: data.token };
}

export async function saveEditorialPhoto(slug: string, path: string, altText: string) {
  await requireContentAdmin();
  if (!editorials.some((item) => item.slug === slug) || typeof path !== 'string' || !path.startsWith(`${slug}/`) || path.includes('..')) {
    return { error: 'Choose a valid editorial image.' };
  }
  const admin = createAdminClient();
  const { data: lastImage, error: orderError } = await admin.from('editorial_images')
    .select('position').eq('editorial_slug', slug).order('position', { ascending: false }).limit(1).maybeSingle();
  if (orderError) return { error: 'Could not determine the next image position.' };
  const { error } = await admin.from('editorial_images').insert({
    editorial_slug: slug,
    storage_path: path,
    public_url: null,
    alt_text: altText.trim().slice(0, 300) || `${slug.replaceAll('-', ' ')} editorial photograph`,
    position: (lastImage?.position ?? -1) + 1,
    published: false,
  });
  if (error) return { error: 'The image uploaded, but the editorial could not be updated.' };
  revalidatePath('/studio');
  revalidatePath('/editorials');
  revalidatePath(`/editorials/${slug}`);
  revalidatePath('/');
  return { success: 'Editorial image uploaded.' };
}

export async function removeEditorialUpload(slug: string, path: string) {
  await requireContentAdmin();
  if (!editorials.some((item) => item.slug === slug) || typeof path !== 'string' || !path.startsWith(`${slug}/`) || path.includes('..')) {
    return { error: 'Choose a valid uploaded editorial photo.' };
  }
  const admin = createAdminClient();
  const { data: image } = await admin.from('editorial_images').select('id,storage_path')
    .eq('editorial_slug', slug).eq('storage_path', path).maybeSingle();
  if (!image) return { error: 'This uploaded image was not found. Refresh the page and try again.' };
  const { error: storageError } = await admin.storage.from('editorial-media').remove([path]);
  if (storageError) return { error: 'The image could not be removed from storage.' };
  const { error: deleteError } = await admin.from('editorial_images').delete().eq('id', image.id);
  if (deleteError) return { error: 'The storage file was deleted, but its editorial record could not be cleared.' };
  revalidatePath('/studio');
  revalidatePath('/editorials');
  revalidatePath(`/editorials/${slug}`);
  revalidatePath('/');
  return { success: 'Uploaded image removed.' };
}

export async function updateEditorial(input: {
  slug: string;
  title: string;
  location: string;
  model: string;
  deck: string;
  body: string;
  photographer: string;
  releaseDate: string;
}) {
  await requireContentAdmin();
  try {
    const base = editorials.find((item) => item.slug === input.slug);
    if (!base) return { error: 'Choose an existing editorial.' };
    const title = input.title.trim().slice(0, 180);
    const deck = input.deck.trim().slice(0, 400);
    const body = input.body.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean).slice(0, 30);
    if (!title || !deck || !body.length || body.join('\n').length > 16000) return { error: 'Add a title, a short introduction, and story text (separate paragraphs with a blank line).' };
    const admin = createAdminClient();
    const { error } = await admin.from('editorial_stories').upsert({
      slug: base.slug,
      title,
      location: input.location.trim().slice(0, 120),
      model: input.model.trim().slice(0, 120),
      deck,
      body,
      photographer: input.photographer.trim().slice(0, 120),
      release_date: input.releaseDate.trim().slice(0, 80),
      status: 'published',
      updated_at: new Date().toISOString(),
    });
    if (error) {
      console.error('Editorial publish database write failed:', error.message);
      return { error: 'Could not save this editorial. Check that the editorial studio migration is applied in Supabase.' };
    }
    const { error: imagePublishError } = await admin.from('editorial_images')
      .update({ published: true }).eq('editorial_slug', base.slug);
    if (imagePublishError) {
      console.error('Editorial image publish failed:', imagePublishError.message);
      return { error: 'Story saved, but its new images are not public yet. Refresh and try publishing again.' };
    }
    revalidatePath('/studio');
    revalidatePath('/editorials');
    revalidatePath(`/editorials/${base.slug}`);
    revalidatePath('/');
    return { success: 'Editorial published.' };
  } catch (error) {
    console.error('Editorial publish action failed:', error);
    return { error: 'Publishing failed. Check the Vercel function log for the editorial publish error.' };
  }
}

export async function saveCatalogueMedia(catalogueId: string, paths: string[], bucket: 'member-media' | 'member-media-r2') {
  await requireContentAdmin();
  if (!/^[0-9a-f-]{36}$/i.test(catalogueId) || !Array.isArray(paths) || paths.length < 1 || paths.length > 100
    || !['member-media', R2_MEDIA_BUCKET_MARKER].includes(bucket)) {
    return { error: 'Choose a catalogue and at least one image.' };
  }
  if (paths.some((path) => typeof path !== 'string' || !path.startsWith(`${catalogueId}/`) || path.includes('..'))) {
    return { error: 'One or more uploaded image paths are invalid.' };
  }
  const admin = createAdminClient();
  const { data: catalogue, error: catalogueError } = await admin.from('catalogues')
    .select('id,title,model_slug,status,product_type').eq('id', catalogueId).maybeSingle();
  if (catalogueError || !catalogue) return { error: 'Catalogue not found.' };

  const { data: lastPhoto, error: orderError } = await admin.from('member_media')
    .select('position').eq('catalogue_id', catalogueId).order('position', { ascending: false }).limit(1).maybeSingle();
  if (orderError) return { error: 'Could not determine the next photo position.' };

  const rows = paths.map((path, index) => ({
    title: catalogue.title,
    alt_text: `${catalogue.title}, photograph ${index + 1}`,
    bucket,
    storage_path: path,
    min_tier: catalogue.product_type === 'magazine_edition' ? 'standard' as const : 'impura' as const,
    model_slug: catalogue.model_slug,
    catalogue_id: catalogue.id,
    position: (lastPhoto?.position ?? -1) + index + 1,
  }));
  const { error } = await admin.from('member_media').insert(rows);
  if (error) return { error: 'Images uploaded, but the catalogue could not be updated. Please retry or contact support.' };
  revalidatePath('/studio');
  if (catalogue.model_slug) revalidatePath(`/models/${catalogue.model_slug}`);
  revalidatePath('/library');
  revalidatePath('/shop');
  return { success: `${rows.length} image${rows.length === 1 ? '' : 's'} uploaded to ${catalogue.title}.` };
}

export async function removeCatalogueUploads(catalogueId: string, paths: string[], bucket: 'member-media' | 'member-media-r2') {
  await requireContentAdmin();
  if (!/^[0-9a-f-]{36}$/i.test(catalogueId) || !Array.isArray(paths) || paths.length > 100
    || !['member-media', R2_MEDIA_BUCKET_MARKER].includes(bucket)) return;
  if (paths.some((path) => typeof path !== 'string' || !path.startsWith(`${catalogueId}/`) || path.includes('..'))) return;
  if (bucket === R2_MEDIA_BUCKET_MARKER) {
    await Promise.all(paths.map((path) => deleteR2Object(path)));
  } else if (paths.length) {
    await createAdminClient().storage.from('member-media').remove(paths);
  }
}

export async function removeCataloguePhoto(catalogueId: string, photoId: string) {
  await requireContentAdmin();
  if (!/^[0-9a-f-]{36}$/i.test(catalogueId) || !/^[0-9a-f-]{36}$/i.test(photoId)) {
    return { error: 'Choose a valid catalogue photo.' };
  }

  const admin = createAdminClient();
  const { data: photo, error: photoError } = await admin.from('member_media')
    .select('id,catalogue_id,bucket,storage_path').eq('id', photoId).eq('catalogue_id', catalogueId).maybeSingle();
  if (photoError || !photo) return { error: 'This photo is no longer in that catalogue. Refresh the page.' };
  if (!['member-media', R2_MEDIA_BUCKET_MARKER].includes(photo.bucket)
    || !photo.storage_path.startsWith(`${catalogueId}/`) || photo.storage_path.includes('..')) {
    return { error: 'This photo does not belong to the private catalogue storage area.' };
  }

  const { data: catalogue, error: catalogueError } = await admin.from('catalogues')
    .select('id,model_slug,title').eq('id', catalogueId).maybeSingle();
  if (catalogueError || !catalogue) return { error: 'Catalogue not found.' };

  try {
    if (photo.bucket === R2_MEDIA_BUCKET_MARKER) await deleteR2Object(photo.storage_path);
    else {
      const { error: storageError } = await admin.storage.from('member-media').remove([photo.storage_path]);
      if (storageError) throw storageError;
    }
  } catch {
    return { error: 'The private photo could not be deleted. The catalogue has not been changed.' };
  }

  const { error: deleteError } = await admin.from('member_media').delete().eq('id', photoId).eq('catalogue_id', catalogueId);
  if (deleteError) {
    return { error: 'The private file was deleted, but its catalogue record could not be cleared. Refresh the page and try again.' };
  }

  revalidatePath('/studio');
  revalidatePath('/models');
  revalidatePath('/shop');
  revalidatePath('/library');
  if (catalogue.model_slug) revalidatePath(`/models/${catalogue.model_slug}`);

  const { count, error: countError } = await admin.from('member_media')
    .select('id', { count: 'exact', head: true }).eq('catalogue_id', catalogueId);
  if (countError) return { error: 'Photo removed, but the remaining photo count could not be checked. Refresh the page before publishing.' };

  if (!count) {
    const { error: unpublishError } = await admin.from('catalogues')
      .update({ status: 'draft', updated_at: new Date().toISOString() }).eq('id', catalogueId);
    if (unpublishError) return { error: 'Last photo removed, but the empty catalogue could not be unpublished. Please unpublish it in Studio.' };
  }

  return { success: !count
    ? 'Photo removed and empty catalogue unpublished.'
    : `Photo removed from ${catalogue.title}.` };
}

export async function moveCataloguePhoto(catalogueId: string, photoId: string, direction: 'up' | 'down') {
  await requireContentAdmin();
  if (!/^[0-9a-f-]{36}$/i.test(catalogueId) || !/^[0-9a-f-]{36}$/i.test(photoId) || !['up', 'down'].includes(direction)) {
    return { error: 'Choose a valid catalogue photo and direction.' };
  }

  const admin = createAdminClient();
  const { data, error } = await admin.rpc('move_catalogue_photo', {
    p_catalogue_id: catalogueId,
    p_photo_id: photoId,
    p_direction: direction,
  });
  if (error) return { error: 'Could not update photo order. Apply the photo ordering migration in Supabase, then try again.' };
  if (data) {
    const { data: catalogue } = await admin.from('catalogues').select('model_slug').eq('id', catalogueId).maybeSingle();
    revalidatePath('/studio');
    revalidatePath('/models');
    revalidatePath('/library');
    if (catalogue?.model_slug) revalidatePath(`/models/${catalogue.model_slug}`);
  }
  return { moved: Boolean(data) };
}

export async function updateCatalogue(input: { catalogueId: string; description: string; stripePriceId: string; publish: boolean }) {
  await requireContentAdmin();
  if (!input || typeof input.catalogueId !== 'string' || typeof input.description !== 'string' || typeof input.stripePriceId !== 'string' || typeof input.publish !== 'boolean') return { error: 'Choose a valid catalogue and enter its details.' };
  if (!/^[0-9a-f-]{36}$/i.test(input.catalogueId)) return { error: 'Choose a valid catalogue.' };
  const description = input.description.trim().slice(0, 2000);
  const stripePriceId = input.stripePriceId.trim();
  const admin = createAdminClient();
  const { data: currentCatalogue, error: catalogueLookupError } = await admin.from('catalogues')
    .select('product_type,stripe_price_id').eq('id', input.catalogueId).maybeSingle();
  if (catalogueLookupError || !currentCatalogue) return { error: 'Could not load this catalogue.' };
  if (currentCatalogue.product_type === 'model_catalogue' && stripePriceId && (input.publish || stripePriceId !== currentCatalogue.stripe_price_id)) {
    const validation = await validateStripeOneTimePrice(stripePriceId);
    if ('error' in validation) return { error: validation.error };
  }
  if (input.publish) {
    if (currentCatalogue.product_type === 'model_catalogue' && !stripePriceId) {
      return { error: 'Add a Stripe price to this Muse catalogue before publishing it for purchase.' };
    }
    const { count, error: countError } = await admin.from('member_media')
      .select('id', { count: 'exact', head: true }).eq('catalogue_id', input.catalogueId);
    if (countError || !count) return { error: 'Upload at least one private image before publishing.' };
  }
  const { data: catalogue, error } = await admin.from('catalogues')
    .update({ description, stripe_price_id: currentCatalogue.product_type === 'model_catalogue' ? stripePriceId || null : null, status: input.publish ? 'published' : 'draft', updated_at: new Date().toISOString() })
    .eq('id', input.catalogueId).select('id,model_slug,product_type').maybeSingle();
  if (error?.code === '23505') return { error: 'This Stripe price is already linked to another catalogue. Use a separate price for this release.' };
  if (error || !catalogue) return { error: 'Could not save this catalogue. Please try again.' };
  revalidatePath('/studio');
  revalidatePath('/models');
  revalidatePath('/shop');
  revalidatePath('/library');
  if (catalogue.model_slug) revalidatePath(`/models/${catalogue.model_slug}`);
  return { success: input.publish ? 'Catalogue published.' : 'Catalogue saved as a draft.' };
}

export async function createMagazineIssue(titleInput: string) {
  await requireContentAdmin();
  if (typeof titleInput !== 'string') return { error: 'Enter an issue title.' };
  const title = titleInput.trim().slice(0, 160);
  if (!title) return { error: 'Enter an issue title.' };
  const { data, error } = await createAdminClient().from('catalogues')
    .insert({ title, description: '', product_type: 'magazine_edition', model_slug: null, stripe_price_id: null, status: 'draft' })
    .select('id').maybeSingle();
  if (error || !data) return { error: 'Could not create the subscriber issue. Apply the latest Supabase migration first.' };
  revalidatePath('/studio');
  revalidatePath('/library');
  return { success: 'Subscriber issue created as a draft. Upload its private pages and publish it when ready.' };
}

export async function createLucyPartTwoCatalogueDraft() {
  await requireContentAdmin();
  const model = models.find((item) => item.slug === 'lucy-manzanillo-part-2');
  if (!model) return { error: 'Lucy Part II is not available in the Muse catalogue.' };

  const admin = createAdminClient();
  const { data: existing, error: lookupError } = await admin.from('catalogues')
    .select('id').eq('product_type', 'model_catalogue').eq('model_slug', model.slug).maybeSingle();
  if (lookupError) return { error: 'Could not check whether Lucy Part II already has an upload slot.' };
  if (existing) return { success: 'Lucy Part II upload slot is already in Studio.' };

  const { error } = await admin.from('catalogues').insert({
    title: 'Lucy — Manzanillo Part II',
    description: '',
    product_type: 'model_catalogue',
    model_slug: model.slug,
    stripe_price_id: null,
    status: 'draft',
  });
  if (error) return { error: 'Could not create the Lucy Part II upload slot. Check that the latest catalogue migration is applied.' };

  revalidatePath('/studio');
  revalidatePath(`/models/${model.slug}`);
  return { success: 'Lucy Part II is ready in Studio. Upload its private images to the draft catalogue.' };
}
