import { notFound } from 'next/navigation';
import { getClient } from '@/src/lib/client';
import { isFactoryToken } from '@/src/lib/factoryLink';
import FactoryContent from './FactoryContent';

export const dynamic = 'force-dynamic';
export const metadata = { robots: { index: false, follow: false } };

// The factory's page — reached by private link, no dashboard login.
export default async function FactoryPage({ params }: { params: { token: string } }) {
  const client = getClient();
  if (!client.inventory.productionBoard || !(await isFactoryToken(params.token))) notFound();
  return <FactoryContent token={params.token} brand={client.name} />;
}
