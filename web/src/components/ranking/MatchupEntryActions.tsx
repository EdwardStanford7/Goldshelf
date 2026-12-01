import { Image as ImageIcon, MoreVertical, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export function MatchupEntryActions({ disabled, entryName, hasImage, onRename, onPickImage }: {
    disabled: boolean;
    entryName: string;
    hasImage: boolean;
    onRename: () => void;
    onPickImage: () => void;
}) {
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button
                    aria-label={`Actions for ${entryName}`}
                    className="absolute top-2 right-2 z-20 border-overlay-button-line bg-overlay-button text-overlay-button-ink transition-opacity duration-150 hover:bg-overlay-button focus-visible:opacity-100 max-[720px]:top-1.5 max-[720px]:right-1.5 min-[721px]:opacity-0 min-[721px]:group-hover:opacity-100 min-[721px]:data-[state=open]:opacity-100"
                    disabled={disabled}
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    size="icon-sm"
                    type="button"
                    variant="outline"
                >
                    <MoreVertical className="size-4" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem disabled={disabled} onSelect={onRename}>
                    <Pencil />Rename
                </DropdownMenuItem>
                <DropdownMenuItem disabled={disabled} onSelect={onPickImage}>
                    <ImageIcon />{hasImage ? "Change Image" : "Pick Image"}
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
