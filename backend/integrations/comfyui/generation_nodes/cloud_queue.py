"""Classify only Studio's authenticated in-process media submissions."""
from ....providers.comfy_image import ComfyImageProvider
from ....providers.comfy_video import MinimaxProvider, SeedanceProvider


_PARTNERS = {node for provider in (ComfyImageProvider, MinimaxProvider, SeedanceProvider)
             for node in provider.nodes.values()}
_MEDIA_SUPPORT = {'LoadImage', 'LoadVideo', 'SaveImage', 'SaveVideo'}


class StudioMedia(dict):
    """In-process marker for the authenticated queue adapter. JSON cannot assert it."""


def studio_requirements(graph, metadata):
    if not isinstance(metadata, StudioMedia):
        return None
    kinds = [node['class_type'] for node in graph.values()]
    slots = sum(kind in _PARTNERS for kind in kinds)
    pure = bool(slots and all(k in _PARTNERS or k in _MEDIA_SUPPORT for k in kinds))
    return slots, pure, metadata['creative_studio_request_id']
