import {createAssetLibrary} from '../../frontend/src/features/assets/asset_library.mjs';
import {bindAssetLibraryService} from '../../frontend/src/application/asset_library_service.js';
import {assetKey} from '../../frontend/src/features/assets/asset_library_model.mjs';
import {ReferenceFolders} from './folders.js';

const root=document.querySelector('#canvas'),el=(tag,cls,text)=>{const node=document.createElement(tag);if(cls)node.className=cls;if(text)node.textContent=text;return node;};
const folders=new ReferenceFolders([
 {id:'characters',parentId:null,name:'角色'},{id:'scenes',parentId:null,name:'场景'},{id:'objects',parentId:null,name:'物品'},{id:'styles',parentId:null,name:'风格'},{id:'sounds',parentId:null,name:'音效'},
 {id:'leading',parentId:'characters',name:'主角设定'},{id:'supporting',parentId:'characters',name:'配角参考'},{id:'interiors',parentId:'scenes',name:'室内空间'},
]);
const samples=[
 ['林间旅人 · 人物设定','image','characters'],['人物造型 · 暖色参考','image','characters'],['旧城天台 · 黄昏','image','scenes'],['雾中山谷 · 远景','image','scenes'],
 ['道具 · 复古相机','image','objects'],['产品光影 · 白瓷','image','objects'],['柔和暖调 · 风格参考','image','styles'],['雨夜蓝调 · 风格参考','image','styles'],
 ['森林公路 · 缓慢推进','video','scenes'],['城市漫游 · 横向平移','video','scenes'],['镜头运动 · 缓慢推进','text','styles'],['主角 · 服装说明','text','leading'],
];
let entries=samples.map(([name,kind,folder],index)=>({id:'example-'+index,assetId:'example-asset-'+index,referenceId:'example-ref-'+index,name,kind,folder,createdAt:'2026-11-04T08:00:00Z',...(kind==='text'?{text:index===10?'镜头从森林公路的远处缓缓推进，晨雾轻轻掠过树梢。保持主体与光线连续，运动自然平稳。':'浅色短外套，简洁的深色内搭。保留原始人物的轮廓、姿态与服装层次。'}:{asset:{version:1,kind,name,filename:kind==='video'?'example-loop.mp4':`example-${index}.png`,subfolder:'',type:'input',assetId:'example-asset-'+index,referenceId:'example-ref-'+index,contentSha256:'a'.repeat(64),byteSize:1024}})}));
const status = el('div', 'reference-status');
status.setAttribute('role', 'status');
status.hidden = true;
root.append(status);

function toAssetFolder(folder) {
    return {
        folderId: folder.id,
        parentId: folder.parentId ?? 'root',
        name: folder.name,
        relativePath: folders.path(folder.id).map(item => item.name).join('/'),
    };
}

const port = {
    async listFolders() {
        return folders.folders.map(toAssetFolder);
    },
    async createFolder(parentId, name) {
        return toAssetFolder(folders.create(parentId === 'root' ? null : parentId, name));
    },
    async search({q = '', kind, offset = 0, limit = 48} = {}) {
        const list = entries.filter(entry => entry.name.toLocaleLowerCase().includes(q.toLocaleLowerCase()) && (!kind || entry.kind === kind));
        return {schemaVersion: 1, entries: list.slice(offset, offset + limit), total: list.length, offset, limit, hasMore: offset + limit < list.length};
    },
    async lookup(input) {
        return entries.find(entry => assetKey(entry) === assetKey(input)) ?? null;
    },
    async remove(id) {
        entries = entries.filter(entry => entry.id !== id);
    },
    async save() { throw new Error('参考页不保存真实收藏'); },
    async register() { throw new Error('参考页不登记真实文件'); },
    async resolve() { throw new Error('参考页不读取真实素材'); },
    async importLegacy() { throw new Error('参考页不导入真实收藏'); },
};

const unbind = bindAssetLibraryService(port);
const library = createAssetLibrary(root, {
    onCreate() {},
    onAdd(entry) {
        status.textContent = `“${entry.name}”已加入参考画布`;
        status.hidden = false;
    },
});
root.querySelector('.dae-library-create').hidden = true;
root.querySelector('.dae-library-divider').hidden = true;
library.dock.querySelector('[aria-expanded]').click();
window.addEventListener('pagehide', () => {
    library.destroy();
    unbind();
}, {once: true});
