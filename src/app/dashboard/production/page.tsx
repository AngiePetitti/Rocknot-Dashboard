import { Suspense } from 'react';
import ProductionContent from './ProductionContent';

export default function ProductionPage() {
  return (
    <Suspense fallback={<div className="p-6 text-gray-400">Loading...</div>}>
      <ProductionContent />
    </Suspense>
  );
}
