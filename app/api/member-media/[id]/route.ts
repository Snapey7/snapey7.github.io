import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getCurrentMembership, membershipAllows } from '@/lib/membership';
import { createR2ReadUrl, R2_MEDIA_BUCKET_MARKER } from '@/lib/member-media-r2';
import { getContentAdminState } from '@/lib/content-admin';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const membership = await getCurrentMembership().catch(() => null);
  const contentAdmin = await getContentAdminState().catch(() => null);
  const { id } = await context.params;
  const supabase = await import('@/lib/supabase/server').then((module) => module.createClient());
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL('/login', request.url));

  const admin = createAdminClient();
  const { data: media, error } = await admin
    .from('member_media')
    .select('id,storage_path,bucket,min_tier,catalogue_id')
    .eq('id', id)
    .maybeSingle();
  if (error || !media) return new Response('Not found.', { status: 404 });
  let entitled = Boolean(contentAdmin?.authorized) || membershipAllows(membership, media.min_tier);
  if (media.catalogue_id) {
    const { data: catalogue } = await admin.from('catalogues').select('status').eq('id', media.catalogue_id).maybeSingle();
    if (catalogue?.status !== 'published') entitled = false;
  }
  if (!entitled) {
    let purchaseQuery = admin.from('portfolio_purchases').select('id').eq('user_id', user.id).eq('status', 'paid');
    purchaseQuery = media.catalogue_id
      ? purchaseQuery.eq('catalogue_id', media.catalogue_id)
      : purchaseQuery.eq('media_id', media.id);
    const { data: purchase } = await purchaseQuery.maybeSingle();
    entitled = Boolean(purchase);
  }
  if (!entitled) return new Response('Purchase or membership required.', { status: 403 });

  try {
    if (media.bucket === R2_MEDIA_BUCKET_MARKER) {
      const signedUrl = await createR2ReadUrl(media.storage_path, 60);
      return NextResponse.redirect(signedUrl, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    const { data: signed, error: signError } = await admin.storage
      .from(media.bucket)
      .createSignedUrl(media.storage_path, 60);
    if (signError || !signed?.signedUrl) return new Response('Media is unavailable.', { status: 404 });
    return NextResponse.redirect(signed.signedUrl, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return new Response('Media is unavailable.', { status: 404 });
  }
}
