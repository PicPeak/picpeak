import React, { useEffect, useState, useMemo } from 'react';
import { useTheme } from '../../contexts/ThemeContext';
import { GalleryLayout, GalleryToolbar, GalleryCategoryChips } from '../../components/gallery';
import type { GallerySortBy } from '../../components/gallery/GallerySortMenu';
import { Camera } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { photoMatchesFilenameSearch, photoNameCompare } from '../../utils/photoFilename';

// Mock photo data for preview
const generateMockPhotos = (count: number) => {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    filename: `photo-${i + 1}.jpg`,
    url: '',
    thumbnail_url: '',
    type: i % 3 === 0 ? 'collage' : 'individual',
    category_id: (i % 4) + 1,
    category_name: ['Ceremony', 'Reception', 'Portraits', 'Party'][i % 4],
    category_slug: ['ceremony', 'reception', 'portraits', 'party'][i % 4],
    size: Math.floor(Math.random() * 5000000) + 1000000,
    uploaded_at: new Date().toISOString(),
  }));
};

const mockCategories = [
  { id: 1, name: 'Ceremony', slug: 'ceremony', is_global: true },
  { id: 2, name: 'Reception', slug: 'reception', is_global: true },
  { id: 3, name: 'Portraits', slug: 'portraits', is_global: true },
  { id: 4, name: 'Party', slug: 'party', is_global: true },
];

export const PreviewPage: React.FC = () => {
  const { t, i18n } = useTranslation();
  const arabic = i18n.resolvedLanguage === 'ar';
  const { setTheme } = useTheme();
  const [brandingSettings, setBrandingSettings] = useState<any>(null);
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  // Mirrors GallerySortMenu's sort union. 'capture_date' falls through to the
  // upload-date branch below — the mock photos carry no EXIF capture date.
  const [sortBy, setSortBy] = useState<GallerySortBy>('date');

  const categories = useMemo(() => mockCategories.map((category, index) => ({
    ...category,
    name: arabic ? ['المراسم', 'الاستقبال', 'صور شخصية', 'الحفل'][index] : category.name,
  })), [arabic]);
  const originals = useMemo(() => generateMockPhotos(12), []);
  const mockPhotos = useMemo(() => originals.map(photo => ({
    ...photo, category_name: categories[photo.category_id - 1].name,
  })), [originals, categories]);
  const mockEvent = {
    event_name: arabic ? 'معرض زفاف تجريبي' : 'Preview Wedding Gallery',
    event_date: new Date().toISOString(),
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };

  useEffect(() => {
    // Listen for theme preview messages from the branding page.
    // Only accept messages from our own origin — the branding page that
    // posts these is served from the same origin as the preview window.
    // Without this check any third-party page could window.open() the
    // preview and postMessage arbitrary `branding`/`theme` payloads.
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type === 'THEME_PREVIEW') {
        setTheme(event.data.theme);
        setBrandingSettings(event.data.branding);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [setTheme]);

  // Filter photos
  const filteredPhotos = useMemo(() => {
    let photos = [...mockPhotos];
    
    // Apply category filter
    if (selectedCategoryId) {
      photos = photos.filter(photo => photo.category_id === selectedCategoryId);
    }
    
    // Apply search filter
    if (searchTerm) {
      photos = photos.filter(photo => photoMatchesFilenameSearch(photo, searchTerm));
    }
    
    // Apply sorting
    photos.sort((a, b) => {
      switch (sortBy) {
        case 'name':
          return photoNameCompare(a, b);
        case 'size':
          return b.size - a.size;
        case 'rating':
          return 0;
        case 'date':
        default:
          return new Date(b.uploaded_at).getTime() - new Date(a.uploaded_at).getTime();
      }
    });
    
    return photos;
  }, [mockPhotos, selectedCategoryId, searchTerm, sortBy]);

  // Custom photo renderer for preview
  const PreviewPhotoGrid: React.FC<{ photos: any[] }> = ({ photos }) => (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
      {photos.map((photo) => (
        <div key={photo.id} className="card-themed overflow-hidden group cursor-pointer">
          <div className="aspect-[4/3] bg-elevated relative">
            <div className="absolute inset-0 flex items-center justify-center">
              <Camera className="w-12 h-12 text-muted-theme" />
            </div>
            <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/60 to-transparent p-2">
              <p className="text-white text-xs truncate">{photo.filename}</p>
              {photo.category_name && (
                <p className="text-white/70 text-xs">{photo.category_name}</p>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <GalleryLayout
      event={mockEvent}
      brandingSettings={brandingSettings}
      showLogout={false}
      showDownloadAll={false}
    >
      <div className="mt-8">
        <div className="text-center mb-6">
          <h2 className="text-xl font-semibold text-theme">{t('gallery.preview.title', 'Theme preview')}</h2>
          <p className="text-muted-theme">{t('gallery.preview.description', 'This is how your galleries will look with the current theme settings.')}</p>
        </div>

        {/* The gallery toolbar and categories, as a gallery shows them */}
        <GalleryToolbar
          search={{ value: searchTerm, onChange: setSearchTerm }}
          sort={{ sortBy, onSortChange: setSortBy }}
          photoCount={filteredPhotos.length}
        />
        <GalleryCategoryChips
          className="mt-4"
          categories={categories}
          photos={mockPhotos}
          selectedCategoryId={selectedCategoryId}
          onCategoryChange={setSelectedCategoryId}
        />

        {/* Photo Grid */}
        <div className="mt-6">
          <PreviewPhotoGrid photos={filteredPhotos} />
        </div>
      </div>
    </GalleryLayout>
  );
};
