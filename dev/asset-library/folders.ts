export interface ReferenceFolder { id:string; parentId:string|null; name:string }
export class ReferenceFolders {
    readonly folders: ReferenceFolder[]=[];
    private readonly nextId:()=>string;
    constructor(seed: readonly ReferenceFolder[]=[],nextId:()=>string=()=>crypto.randomUUID()) { this.nextId=nextId;this.folders=seed.map(folder=>({...folder})); }
    children(parentId:string|null): ReferenceFolder[] { return this.folders.filter(folder=>folder.parentId===parentId); }
    get(id:string): ReferenceFolder { const folder=this.folders.find(folder=>folder.id===id);if(!folder)throw new Error('这个目录已不可用');return folder; }
    path(id:string|null): ReferenceFolder[] { const result:ReferenceFolder[]=[],seen=new Set<string>();while(id!==null){if(seen.has(id))throw new Error('目录层级无效');seen.add(id);const folder=this.get(id);result.unshift(folder);id=folder.parentId;}return result; }
    create(parentId:string|null,raw:string): ReferenceFolder {
        if(parentId!==null)this.path(parentId);
        const name=raw.trim();if(!name)throw new Error('请输入文件夹名称');if(name.length>64)throw new Error('名称最多64个字符');
        if(/[\\/\u0000-\u001f]/.test(name)||name==='.'||name==='..')throw new Error('名称不能包含路径分隔符');
        if(this.children(parentId).some(folder=>folder.name.toLocaleLowerCase()===name.toLocaleLowerCase()))throw new Error('当前目录已有同名文件夹');
        const folder={id:this.nextId(),parentId,name};this.folders.push(folder);return {...folder};
    }
}
