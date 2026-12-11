"""Video profile construction only; no model bytes, host queue or inference."""
import unittest
from backend.providers.native import NativeProvider, ModelInventory
from backend.providers.high_video import FlexVideoProvider, FLEX_SIGMAS
from backend.providers.parameters import VIDEO_MODEL, BASE_VIDEO_MODEL, BASE_REFERENCE_VIDEO_MODEL, VIDEO_FILES

class VideoProfileTests(unittest.TestCase):
    def provider(self, profile, reference=False):
        if profile == 'base':
            variant = 'ref2va' if reference else 'fl2va'
            names = {**VIDEO_FILES, 'diffusion_models': f'minimax_h3_{variant}_pruned_int8_convrot.safetensors',
                     'loras': f'pika_h3_flex_{variant}_v1_bf16.safetensors'}
            bindings = {key: {'name':name,'path':'/not-read/'+name,'sha256':'a'*64} for key,name in names.items()}
            return FlexVideoProvider(low=True, reference=reference, inventory=ModelInventory(bindings, lambda:[]),
                                     queue=None, media_input=lambda item:'reference.png')
        keys = set(VIDEO_FILES)
        bindings = {key: {'name':key+'.safetensors','path':'/not-read/'+key,'sha256':'a'*64} for key in keys}
        return NativeProvider('video', inventory=ModelInventory(bindings, lambda:[]), queue=None, media_input=lambda item:'reference.png', reference=reference, video_profile=profile)
    def data(self, model, mode='text2video', settings=None):
        return {'config':{'kind':'video','model':model,'mode':mode,'settings':settings or {'width':512,'height':288,'duration':2,'seed':7}},'segments':[{'type':'text','text':'Synthetic video profile check'}]}
    def test_reference_duration_budget_is_checked_before_converting_any_clip(self):
        from backend.contracts.errors import InvalidInput
        from unittest.mock import Mock
        provider = self.provider('base', reference=True)
        provider.inspect_video = Mock(return_value=(8, False, False))
        provider.prepare_video = Mock()
        with self.assertRaisesRegex(InvalidInput, '15'):
            provider.stage_references([{'kind':'video'},{'kind':'video'}])
        self.assertEqual(provider.inspect_video.call_count, 2)
        provider.prepare_video.assert_not_called()

    def test_low_tier_loads_its_flex_adapter_and_uses_tiled_decode(self):
        provider=self.provider('base');prepared=provider.build(self.data(BASE_VIDEO_MODEL),[],'low-tier-text')
        self.assertEqual(provider.id,'local-h3-base')
        self.assertEqual(prepared['model'],BASE_VIDEO_MODEL)
        self.assertNotIn('turbo',prepared['graph'])
        self.assertEqual(prepared['graph']['flex']['inputs']['lora_name'], 'pika_h3_flex_fl2va_v1_bf16.safetensors')
        self.assertEqual(prepared['graph']['guider']['inputs']['model'], ['flex',0])
        self.assertEqual(prepared['graph']['decode_video']['class_type'], 'VAEDecodeTiled')
        self.assertEqual(prepared['graph']['schedule']['inputs']['sigmas'],FLEX_SIGMAS)
        self.assertEqual(prepared['graph']['sampler']['inputs']['sampler_name'],'lcm')
        self.assertEqual(prepared['graph']['video']['inputs']['fps'],24.0)
        self.assertEqual(prepared['graph']['condition']['class_type'],'MiniMaxH3ImageToVideo')
    def test_low_tier_reference_keeps_order_and_identity(self):
        provider=self.provider('base',reference=True);media=[{'kind':'image'},{'kind':'image'}]
        prepared=provider.build(self.data(BASE_REFERENCE_VIDEO_MODEL,'image2video'),media,'low-tier-reference')
        self.assertEqual(provider.id,'local-h3-reference-base')
        self.assertEqual(prepared['graph']['flex']['inputs']['lora_name'],'pika_h3_flex_ref2va_v1_bf16.safetensors')
        self.assertEqual(prepared['model'],BASE_REFERENCE_VIDEO_MODEL)
        self.assertEqual(prepared['graph']['condition']['class_type'],'MiniMaxH3ReferenceToVideo')
        self.assertEqual(prepared['graph']['condition']['inputs']['ref_images.ref_image_0'],['reference_0',0])
        self.assertEqual(prepared['graph']['condition']['inputs']['ref_images.ref_image_1'],['reference_1',0])
        self.assertNotIn('turbo',prepared['graph'])
    def test_flex_keeps_aligned_preset_dimensions_in_the_native_graph(self):
        settings = {'width': 864, 'height': 480, 'duration': 2, 'seed': 7}
        for model, mode, media in (
            (BASE_VIDEO_MODEL, 'text2video', []),
            (BASE_REFERENCE_VIDEO_MODEL, 'image2video', [{'kind': 'image'}]),
        ):
            with self.subTest(model=model):
                provider = self.provider('base', reference=bool(media))
                prepared = provider.build(self.data(model, mode, settings), media, '480p-dimensions')
                condition = prepared['graph']['condition']['inputs']
                self.assertEqual((condition['width'], condition['height']), (864, 480))

    def test_legacy_routes_stay_separate_and_frozen(self):
        legacy=self.provider('turbo');prepared=legacy.build(self.data(VIDEO_MODEL),[],'original-video')
        self.assertEqual(legacy.id,'local-h3')
        self.assertEqual(prepared['model'],VIDEO_MODEL)
        self.assertIn('turbo',prepared['graph'])
        self.assertEqual(prepared['graph']['schedule']['inputs']['steps'],8)
        self.assertEqual(legacy.build(self.data(VIDEO_MODEL),[],'original-video'),prepared)
        legacy_ref=self.provider('turbo',reference=True)
        self.assertEqual(legacy_ref.id,'local-h3-reference')
        self.assertEqual(legacy_ref.model,__import__('backend.providers.parameters',fromlist=['REFERENCE_VIDEO_MODEL']).REFERENCE_VIDEO_MODEL)
    def test_low_tier_ignores_a_turbo_request_in_saved_settings(self):
        provider=self.provider('base');
        prepared=provider.build(self.data(BASE_VIDEO_MODEL,settings={'width':512,'height':288,'duration':2,'turbo':True,'seed':7}),[],'low-tier-turbo-request')
        self.assertNotIn('turbo',prepared['graph'])
        self.assertEqual(prepared['graph']['schedule']['inputs']['sigmas'],FLEX_SIGMAS)
    def test_catalog_and_routing_register_the_low_tier_models(self):
        from backend.generation.service import MODELS
        self.assertEqual(MODELS[BASE_VIDEO_MODEL], 'local-h3-base')
        self.assertEqual(MODELS[BASE_REFERENCE_VIDEO_MODEL], 'local-h3-reference-base')
        self.assertEqual(MODELS[VIDEO_MODEL], 'local-h3')
        self.assertEqual(self.provider('base').id, MODELS[BASE_VIDEO_MODEL])
        self.assertEqual(self.provider('base', reference=True).id, MODELS[BASE_REFERENCE_VIDEO_MODEL])
